import {test, expect} from '@playwright/test';
import type {APIRequestContext, Page} from '@playwright/test';
import {loginUser, baseUrl, apiUserHeaders, apiCreateUser, apiCreateRepo, apiCreateIssue, apiCreateFiles, apiCreatePR, apiCloseIssue, apiAddCollaborator, randomString} from './utils.ts';

// Live page updates (web_src/js/features/live.ts): a page shows what others change without a
// reload. Every change below is made through the API, outside of the tab that is being watched.

async function api(request: APIRequestContext, method: 'post' | 'patch' | 'delete', path: string, user: string, data?: Record<string, unknown>) {
  const response = await request[method](`${baseUrl()}/api/v1${path}`, {headers: apiUserHeaders(user), data});
  if (!response.ok()) throw new Error(`${method} ${path} failed: ${response.status()} ${await response.text()}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

// The page must be connected to the event channel before a change is made, or the event is missed.
async function waitForLive(page: Page) {
  await expect(page.locator('html[data-user-events-connected]')).toBeAttached();
  // marks this document: it is gone if the page reloads instead of updating in place
  await page.evaluate(() => { (window as any).liveTestSameDocument = true });
}

async function expectNotReloaded(page: Page) {
  expect(await page.evaluate(() => (window as any).liveTestSameDocument)).toBe(true);
}

async function setup(request: APIRequestContext, page: Page, prefix: string) {
  const owner = `${prefix}-owner-${randomString(8)}`;
  const other = `${prefix}-other-${randomString(8)}`;
  const repo = `${prefix}-${randomString(8)}`;
  await Promise.all([apiCreateUser(request, owner), apiCreateUser(request, other)]);
  await Promise.all([
    (async () => {
      await apiCreateRepo(request, {name: repo, headers: apiUserHeaders(owner)});
      await apiAddCollaborator(request, owner, repo, other, {headers: apiUserHeaders(owner)});
    })(),
    loginUser(page, owner),
  ]);
  return {owner, other, repo};
}

test.describe('live updates', () => {
  test('issue conversation follows comments, edits, deletes and state', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-issue');
    await apiCreateIssue(request, {owner, repo, title: 'live issue', body: 'first', headers: apiUserHeaders(owner)});
    await page.goto(`/${owner}/${repo}/issues/1`);
    await waitForLive(page);

    // a draft being typed must survive every update
    const draft = `draft-${randomString(8)}`;
    await page.getByPlaceholder('Leave a comment').fill(draft);

    // new comment
    const comment = await api(request, 'post', `/repos/${owner}/${repo}/issues/1/comments`, other, {body: 'comment one'});
    const commentEl = page.locator(`#issuecomment-${comment.id}`);
    await expect(commentEl.locator('.render-content')).toHaveText('comment one');

    // the inserted comment behaves like one rendered at page load: its menu opens
    await commentEl.locator('.context-dropdown').click();
    await expect(commentEl.locator('.context-dropdown .menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(commentEl.locator('.context-dropdown .menu')).toBeHidden();

    // edited comment
    await api(request, 'patch', `/repos/${owner}/${repo}/issues/comments/${comment.id}`, other, {body: 'comment edited'});
    await expect(commentEl.locator('.render-content')).toHaveText('comment edited');

    // title and state
    await api(request, 'patch', `/repos/${owner}/${repo}/issues/1`, other, {title: 'live issue renamed'});
    await expect(page.locator('#issue-title-display h1')).toContainText('live issue renamed');
    await apiCloseIssue(request, owner, repo, 1, {headers: apiUserHeaders(other)});
    await expect(page.locator('.issue-title-header .issue-state-label')).toContainText('Closed');
    // the button follows the state, and still knows a comment is being written
    await expect(page.locator('#status-button')).toHaveAttribute('value', 'reopen');
    await expect(page.locator('#status-button')).toContainText('Reopen with Comment');

    // deleted comment
    await api(request, 'delete', `/repos/${owner}/${repo}/issues/comments/${comment.id}`, other);
    await expect(commentEl).toHaveCount(0);

    await expect(page.getByPlaceholder('Leave a comment')).toHaveValue(draft);
    await expectNotReloaded(page);
  });

  test('a comment being edited is not replaced under the editor', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-edit');
    await apiCreateIssue(request, {owner, repo, title: 'live edit', body: 'first', headers: apiUserHeaders(owner)});
    const comment = await api(request, 'post', `/repos/${owner}/${repo}/issues/1/comments`, owner, {body: 'mine'});
    await page.goto(`/${owner}/${repo}/issues/1`);
    await waitForLive(page);

    const commentEl = page.locator(`#issuecomment-${comment.id}`);
    await commentEl.locator('.context-dropdown').click();
    await commentEl.locator('.context-dropdown .menu .edit-content').click();
    const editor = commentEl.locator('.edit-content-zone textarea');
    await expect(editor).toHaveValue('mine'); // the editor loads the comment's text when it is ready
    await editor.fill('mine, being edited');

    // someone else changes the same comment and adds another one
    await api(request, 'patch', `/repos/${owner}/${repo}/issues/comments/${comment.id}`, owner, {body: 'changed elsewhere'});
    const second = await api(request, 'post', `/repos/${owner}/${repo}/issues/1/comments`, other, {body: 'second'});
    await expect(page.locator(`#issuecomment-${second.id} .render-content`)).toHaveText('second');
    await expect(editor).toHaveValue('mine, being edited');

    // once the edit is cancelled, the comment catches up
    await commentEl.getByRole('button', {name: 'Cancel'}).click();
    await expect(commentEl.locator('.render-content')).toHaveText('changed elsewhere');
    await expectNotReloaded(page);
  });

  test('reactions of others appear', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-react');
    await apiCreateIssue(request, {owner, repo, title: 'live reactions', body: 'first', headers: apiUserHeaders(owner)});
    await page.goto(`/${owner}/${repo}/issues/1`);
    await waitForLive(page);
    const reactions = page.locator('.comment-list > .timeline-item').first().locator('.bottom-reactions');
    await expect(reactions).toHaveCount(0);

    await api(request, 'post', `/repos/${owner}/${repo}/issues/1/reactions`, other, {content: '+1'});
    await expect(reactions.locator('.reaction-count')).toHaveText('1');
    await expectNotReloaded(page);
  });

  test('dashboard feed and issue list follow activity', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-dash');
    await page.goto('/');
    await waitForLive(page);
    const title = `dash-${randomString(8)}`;
    await expect(page.locator('#activity-feed')).not.toContainText(title);
    await apiCreateIssue(request, {owner, repo, title, headers: apiUserHeaders(other)});
    await expect(page.locator('#activity-feed')).toContainText(title);
    await expectNotReloaded(page);

    await page.goto('/issues?type=created_by&state=open');
    await waitForLive(page);
    const mine = `mine-${randomString(8)}`;
    await expect(page.locator('#issue-list')).not.toContainText(mine);
    await apiCreateIssue(request, {owner, repo, title: mine, headers: apiUserHeaders(owner)});
    await expect(page.locator('#issue-list')).toContainText(mine);
    await expectNotReloaded(page);
  });

  test('issue sidebar follows labels and assignees', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-side');
    await apiCreateIssue(request, {owner, repo, title: 'live sidebar', headers: apiUserHeaders(owner)});
    const label = await api(request, 'post', `/repos/${owner}/${repo}/labels`, owner, {name: 'live-label', color: '#00aabb'});
    await page.goto(`/${owner}/${repo}/issues/1`);
    await waitForLive(page);
    const sidebar = page.locator('.issue-content-right');
    // each combo has a menu with every choice (hidden until opened) and a list of the chosen ones
    const chosen = (name: string) => sidebar.locator('.issue-sidebar-combo > .ui.list .item:visible', {hasText: name});
    await expect(chosen('live-label')).toHaveCount(0);

    await api(request, 'post', `/repos/${owner}/${repo}/issues/1/labels`, other, {labels: [label.id]});
    await expect(chosen('live-label')).toHaveCount(1);
    await api(request, 'patch', `/repos/${owner}/${repo}/issues/1`, other, {assignees: [other]});
    await expect(chosen(other)).toHaveCount(1);

    // the replaced sidebar still works: its menus open
    const combo = sidebar.locator('.issue-sidebar-combo', {has: page.locator('.ui.dropdown .menu .item', {hasText: 'live-label'})});
    await combo.locator('.ui.dropdown > a.fixed-text').click();
    await expect(combo.locator('.ui.dropdown > .menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expectNotReloaded(page);
  });

  test('pull request follows pushed commits', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-pull');
    await apiCreateFiles(request, owner, repo, [{path: 'feature.txt', content: 'one'}], {newBranch: 'feature', headers: apiUserHeaders(owner)});
    const index = await apiCreatePR(request, owner, repo, 'feature', 'main', 'live pull', {headers: apiUserHeaders(owner)});
    await page.goto(`/${owner}/${repo}/pulls/${index}`);
    await waitForLive(page);
    const commitsTab = page.locator('.ui.pull.tabs.container a.item[href$="/commits"] .ui.small.label');
    await expect(commitsTab).toHaveText('1');

    await apiCreateFiles(request, owner, repo, [{path: 'second.txt', content: 'two'}], {branch: 'feature', headers: apiUserHeaders(other)});
    await expect(commitsTab).toHaveText('2');
    await expect(page.locator('.comment-list')).toContainText('added 1 commit');

    // merged elsewhere: the state label follows, and the merge box of the open pull request goes away or changes
    await api(request, 'post', `/repos/${owner}/${repo}/pulls/${index}/merge`, owner, {Do: 'merge'});
    await expect(page.locator('.issue-title-header .issue-state-label')).toContainText('Merged');
    await expectNotReloaded(page);
  });

  test('issue list follows new and closed issues', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-list');
    await apiCreateIssue(request, {owner, repo, title: 'existing issue', headers: apiUserHeaders(owner)});
    await page.goto(`/${owner}/${repo}/issues`);
    await waitForLive(page);
    await expect(page.locator('#issue-list > .item')).toHaveCount(1);

    await apiCreateIssue(request, {owner, repo, title: 'issue from elsewhere', headers: apiUserHeaders(other)});
    await expect(page.locator('#issue-list > .item')).toHaveCount(2);
    await expect(page.locator('#issue-list')).toContainText('issue from elsewhere');
    // the counter in the repository's tab bar follows too
    await expect(page.locator('overflow-menu a.item[href$="/issues"] .ui.small.label')).toHaveText('2');

    await apiCloseIssue(request, owner, repo, 1, {headers: apiUserHeaders(other)});
    await expect(page.locator('#issue-list > .item')).toHaveCount(1);
    await expect(page.locator('#issue-list')).not.toContainText('existing issue');
    await expectNotReloaded(page);
  });

  test('repository home follows pushes', async ({page, request}) => {
    const {owner, other, repo} = await setup(request, page, 'live-code');
    await page.goto(`/${owner}/${repo}`);
    await waitForLive(page);
    const fileName = `pushed-${randomString(8)}.txt`;
    await expect(page.locator('#repo-files-table')).not.toContainText(fileName);

    await apiCreateFiles(request, owner, repo, [{path: fileName, content: 'hello'}], {headers: apiUserHeaders(other)});
    await expect(page.locator('#repo-files-table')).toContainText(fileName);
    await expectNotReloaded(page);
  });

  test('events of a repository are not sent to users who cannot read it', async ({page, request}) => {
    const owner = `live-priv-owner-${randomString(8)}`;
    const outsider = `live-priv-outsider-${randomString(8)}`;
    const repo = `live-priv-${randomString(8)}`;
    await Promise.all([apiCreateUser(request, owner), apiCreateUser(request, outsider)]);
    await Promise.all([
      api(request, 'post', '/user/repos', owner, {name: repo, private: true, auto_init: true}),
      loginUser(page, outsider),
    ]);

    // record every event this tab receives
    await page.addInitScript(() => {
      (window as any).liveTestEvents = [];
      const NativeSharedWorker = window.SharedWorker;
      window.SharedWorker = class extends NativeSharedWorker {
        constructor(url: string | URL, opts?: string | WorkerOptions) {
          super(url, opts);
          this.port.addEventListener('message', (e) => { (window as any).liveTestEvents.push(e.data) });
        }
      };
    });
    await page.goto('/');
    await waitForLive(page);

    await apiCreateIssue(request, {owner, repo, title: 'secret issue', headers: apiUserHeaders(owner)});
    // an event the outsider may get proves the channel delivers, and marks the point in time
    const ownRepo = `live-priv-own-${randomString(8)}`;
    await api(request, 'post', '/user/repos', outsider, {name: ownRepo, auto_init: true});
    await apiCreateIssue(request, {owner: outsider, repo: ownRepo, title: 'own issue', headers: apiUserHeaders(outsider)});

    await expect.poll(async () => {
      return await page.evaluate(() => (window as any).liveTestEvents.filter((m: any) => m?.msgData?.eventType === 'repo-activity').length);
    }).toBeGreaterThan(0);
    const privateRepoId = (await api(request, 'patch', `/repos/${owner}/${repo}`, owner, {description: 'x'})).id;
    const repoIds = await page.evaluate(() => (window as any).liveTestEvents.filter((m: any) => m?.msgData?.eventType === 'repo-activity').map((m: any) => m.msgData.eventData.repoId));
    expect(repoIds).not.toContain(privateRepoId);
  });
});
