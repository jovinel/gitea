// Live page updates.
//
// The server pushes a small "repo-activity" event whenever something changes in a repository
// (services/websocket/repo_activity.go). The event only says where the change happened, so when
// it concerns the page being shown, this module fetches that page again in the background and
// updates the regions of it that changed, without a reload.
//
// Three ways to update a region, because Gitea attaches behaviour to elements in different ways:
// * "morph": change the existing elements in place. They keep the listeners that were attached
//   once at page load. Used where nothing in the region manages its own state.
// * "replace": swap the region for the freshly rendered one, so "data-global-init" and the other
//   observer-based init functions run on it as they would on a page load.
// * "list": the region is a list of items with ids (the issue timeline). New items are inserted,
//   removed ones removed, changed ones replaced, and unchanged ones are left untouched.
//
// A region the user is working in (typing, an open dropdown, selected text ...) is left alone and
// updated once they are done.
import {Idiomorph} from 'idiomorph';
import {GET} from '../modules/fetch.ts';
import {onUserEvent} from '../modules/worker.ts';
import {parseIssuePageInfo} from '../utils.ts';
import {initRepoIssueContentHistory} from './repo-issue-content.ts';
import {triggerEditorContentChanged} from './comp/EditorMarkdown.ts';
import {isElemVisible} from '../utils/dom.ts';
import type {RepoActivityData} from '../types.ts';

type LiveRegion = {
  type: 'morph' | 'replace' | 'list' | 'morph-each',
  selector: string,
  /** "list": the direct child that ends the list, items after it are not touched */
  until?: string,
  /** "morph-each": the attribute that pairs an old element with its fresh one */
  key?: string,
  /** the region is left alone while it contains a match of this selector */
  busyIf?: string,
  /** never update the region again once the user has interacted with it */
  frozenByInteraction?: boolean,
  /** called after the region was updated */
  afterUpdate?: () => void,
};

type LivePageContext = {
  repoId: number,
  issueIndex: number,
};

type LivePage = {
  /** the page is live when this selector matches */
  selector: string,
  wants: (ev: RepoActivityData, ctx: LivePageContext) => boolean,
  regions: Array<LiveRegion>,
  /** called after an update that inserted or replaced elements */
  afterChange?: () => void,
};

const issueKinds = ['issue', 'pull'];
const inRepo = (ev: RepoActivityData, ctx: LivePageContext) => Boolean(ctx.repoId) && ev.repoId === ctx.repoId;

// the tab bar of a repository: its counters (open issues, open pull requests ...)
const repoHeaderCounters: LiveRegion = {type: 'morph-each', selector: '.page-content.repository overflow-menu a.item[href]', key: 'href'};

const livePages: Array<LivePage> = [
  {
    // issue or pull request: the conversation
    selector: '.page-content.repository.view.issue .comment-list',
    wants: (ev, ctx) => inRepo(ev, ctx) && (
      (issueKinds.includes(ev.kind) && ev.index === ctx.issueIndex) ||
      // commits, checks and workflow runs change a pull request's timeline and merge box
      (['code', 'status', 'actions'].includes(ev.kind) && Boolean(document.querySelector('.page-content.repository.view.issue.pull')))
    ),
    regions: [
      {type: 'morph', selector: '.issue-title-header', busyIf: '#issue-title-editor:not(.tw-hidden)'},
      {type: 'morph', selector: '.ui.pull.tabs.container'},
      {type: 'list', selector: '.comment-list', until: '#timeline-comments-end'},
      {type: 'replace', selector: '.comment-list > .pull-merge-box', frozenByInteraction: true},
      {
        type: 'morph', selector: '#status-button',
        // its text depends on whether a comment is being written, let the comment form set it again
        afterUpdate: () => {
          const editor = document.querySelector<HTMLElement>('#comment-form .combo-markdown-editor');
          if (editor) triggerEditorContentChanged(editor);
        },
      },
      {type: 'replace', selector: '.issue-content-right'},
      repoHeaderCounters,
    ],
    // the "edited" history menu of comments is added by script, fresh comments need it too
    afterChange: () => { initRepoIssueContentHistory() },
  },
  {
    // pull request: the commits tab
    selector: '.page-content.repository.view.issue.pull.commits',
    wants: (ev, ctx) => inRepo(ev, ctx) && ((ev.kind === 'pull' && ev.index === ctx.issueIndex) || ['code', 'status'].includes(ev.kind)),
    regions: [
      {type: 'morph', selector: '.issue-title-header', busyIf: '#issue-title-editor:not(.tw-hidden)'},
      {type: 'morph', selector: '.ui.pull.tabs.container'},
      {type: 'morph', selector: '#commits-table'},
      repoHeaderCounters,
    ],
  },
  {
    // pull request: the files tab. The diff is left alone, people are reading or reviewing it.
    selector: '.page-content.repository.view.issue.pull.files',
    wants: (ev, ctx) => inRepo(ev, ctx) && ev.kind === 'pull' && ev.index === ctx.issueIndex,
    regions: [
      {type: 'morph', selector: '.issue-title-header', busyIf: '#issue-title-editor:not(.tw-hidden)'},
      {type: 'morph', selector: '.ui.pull.tabs.container'},
      repoHeaderCounters,
    ],
  },
  {
    // issue list and pull request list of a repository, issues of a milestone
    selector: '.page-content.repository.issue-list, .page-content.repository.milestone-issue-list',
    wants: (ev, ctx) => inRepo(ev, ctx) && (issueKinds.includes(ev.kind) || ev.kind === 'status'),
    regions: [
      {type: 'morph', selector: '#issue-list'},
      {type: 'morph', selector: '#issue-filters .issue-list-toolbar-left .small-menu-items'},
      {type: 'morph', selector: '.page-content .pagination.menu'},
      repoHeaderCounters,
    ],
  },
  {
    // the user's issues and pull requests across repositories
    selector: '.page-content.dashboard.issues',
    wants: (ev) => issueKinds.includes(ev.kind) || ev.kind === 'status',
    regions: [
      {type: 'morph', selector: '#issue-list'},
      {type: 'morph', selector: '.page-content.dashboard.issues .flex-container-nav'},
      {type: 'morph', selector: '.page-content.dashboard.issues .list-header .small-menu-items'},
      {type: 'morph', selector: '.page-content .pagination.menu'},
    ],
  },
  {
    // repository home and directory listings
    selector: '.page-content.repository.file.list #repo-files-table',
    wants: (ev, ctx) => inRepo(ev, ctx) && ['code', 'status', 'issue', 'pull', 'release', 'actions'].includes(ev.kind),
    regions: [
      {type: 'morph', selector: '#repo-files-table'},
      {type: 'morph', selector: '.repo-home-sidebar-top'},
      {type: 'morph', selector: '.repo-home-sidebar-bottom'},
      repoHeaderCounters,
    ],
  },
  {
    selector: '.page-content.repository.commits',
    wants: (ev, ctx) => inRepo(ev, ctx) && ['code', 'status'].includes(ev.kind),
    regions: [
      {type: 'morph', selector: '#commits-table'},
      repoHeaderCounters,
    ],
  },
  {
    selector: '.page-content.repository.branches',
    wants: (ev, ctx) => inRepo(ev, ctx) && ['code', 'status', 'pull'].includes(ev.kind),
    regions: [
      {type: 'morph', selector: '.page-content.repository.branches > .ui.container'},
      repoHeaderCounters,
    ],
  },
  {
    selector: '.page-content.repository.releases, .page-content.repository.tags',
    wants: (ev, ctx) => inRepo(ev, ctx) && ['release', 'code'].includes(ev.kind),
    regions: [
      {type: 'morph', selector: '.page-content.repository > .ui.container'},
      repoHeaderCounters,
    ],
  },
  {
    // workflow runs of a repository
    selector: '.page-content.repository.actions .run-list',
    wants: (ev, ctx) => inRepo(ev, ctx) && ev.kind === 'actions',
    regions: [
      {type: 'morph', selector: '.page-content.repository.actions .run-list'},
      repoHeaderCounters,
    ],
  },
  {
    // the activity feed of the dashboard
    selector: '.page-content.dashboard.feeds #activity-feed',
    wants: () => true,
    regions: [
      {type: 'morph', selector: '#activity-feed'},
    ],
  },
];

// Server-rendered HTML of each region and list item as it was last applied to the page. A region
// is only touched when the server renders it differently than this, so the changes scripts made
// to the page (opened panels, rendered diagrams ...) survive until the content really changes.
const appliedHtml = new Map<string, string>();
const interacted = new WeakSet<Element>();
let changeCount = 0; // regions and list items inserted or replaced

let livePage: LivePage | undefined;
const pageContext: LivePageContext = {repoId: 0, issueIndex: 0};

function listItems(container: Element, until?: string): Array<Element> {
  const items: Array<Element> = [];
  for (const child of container.children) {
    if (until && child.matches(until)) break;
    items.push(child);
  }
  return items;
}

// Items are identified by their id. The few without one are identified by what they look like
// and their position among their kind.
function listItemKeys(items: Array<Element>): Array<string> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    if (item.id) return `#${item.id}`;
    const kind = `${item.tagName}.${item.className}`;
    const n = seen.get(kind) ?? 0;
    seen.set(kind, n + 1);
    return `${kind}:${n}`;
  });
}

function isUserBusyIn(el: Element, region: LiveRegion): boolean {
  if (region.frozenByInteraction && interacted.has(el)) return true;
  if (region.busyIf && el.querySelector(region.busyIf)) return true;

  // typing, or about to
  const active = document.activeElement;
  if (active && active !== document.body && el.contains(active) && active.matches('input, textarea, select, [contenteditable]')) return true;
  // an open menu or popup
  if (el.querySelector('.ui.dropdown.active, .ui.dropdown.visible')) return true;
  // a comment being edited, or a reply being written
  for (const zone of el.querySelectorAll<HTMLElement>('.edit-content-zone, .comment-code-cloud form')) {
    if (isElemVisible(zone)) return true;
  }
  // something typed or ticked but not submitted
  for (const field of el.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type=hidden]), textarea')) {
    if (field.type === 'checkbox' || field.type === 'radio') {
      if ((field as HTMLInputElement).checked !== (field as HTMLInputElement).defaultChecked) return true;
    } else if (field.value !== field.defaultValue && isElemVisible(field)) {
      return true;
    }
  }
  // selected text, e.g. for a quote reply or a copy
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount && el.contains(selection.getRangeAt(0).commonAncestorContainer));
}

// Elements that manage their own state are not morphed: they are swapped for fresh copies after
// the morph, which the global observer then initializes as on a page load.
const selectorSelfManaged = '.ui.dropdown, [data-global-init]';
let protectCounter = 0;

function morphElement(oldEl: Element, freshEl: Element) {
  const protectedHtml = new Map<string, string>();
  for (const el of freshEl.querySelectorAll(selectorSelfManaged)) {
    const id = String(++protectCounter);
    protectedHtml.set(id, el.outerHTML);
    el.setAttribute('data-live-protect', id);
  }
  const parent = oldEl.parentElement!;
  Idiomorph.morph(oldEl, freshEl, {
    morphStyle: 'outerHTML',
    callbacks: {
      // an open menu keeps its content until it is closed
      beforeNodeMorphed: (oldNode: Node) => !(oldNode instanceof Element && oldNode.matches('.ui.dropdown.active')),
      // keep what scripts added for accessibility and layout, the server never renders those
      beforeAttributeUpdated: (name: string, _node: Element, mutationType: 'update' | 'remove') => {
        return !(mutationType === 'remove' && /^(aria-|role$|tabindex$|style$|id$|for$)/.test(name));
      },
    },
  });
  for (const [id, html] of protectedHtml) {
    const el = parent.querySelector(`[data-live-protect="${CSS.escape(id)}"]`);
    if (!el) continue;
    const template = document.createElement('template');
    template.innerHTML = html;
    el.replaceWith(template.content);
  }
}

function flashInserted(el: Element) {
  el.classList.add('live-inserted');
  el.addEventListener('animationend', () => el.classList.remove('live-inserted'), {once: true});
}

// Each sync function returns true if it had to leave something for later because the user is busy there.

function syncMorph(region: LiveRegion, oldEl: Element, freshEl: Element): boolean {
  const html = freshEl.outerHTML;
  if (appliedHtml.get(region.selector) === html) return false;
  if (isUserBusyIn(oldEl, region)) return true;
  morphElement(oldEl, document.importNode(freshEl, true));
  appliedHtml.set(region.selector, html);
  region.afterUpdate?.();
  return false;
}

function syncReplace(region: LiveRegion, oldEl: Element, freshEl: Element): boolean {
  const html = freshEl.outerHTML;
  if (appliedHtml.get(region.selector) === html) return false;
  if (isUserBusyIn(oldEl, region)) return true;
  oldEl.replaceWith(document.importNode(freshEl, true));
  appliedHtml.set(region.selector, html);
  changeCount++;
  region.afterUpdate?.();
  return false;
}

function syncMorphEach(region: LiveRegion, freshDoc: Document): boolean {
  const key = region.key!;
  const freshByKey = new Map<string, Element>();
  for (const el of freshDoc.querySelectorAll(region.selector)) freshByKey.set(el.getAttribute(key)!, el);
  for (const oldEl of document.querySelectorAll(region.selector)) {
    const freshEl = freshByKey.get(oldEl.getAttribute(key)!);
    if (!freshEl) continue;
    const snapshotKey = `${region.selector}@${oldEl.getAttribute(key)}`;
    const html = freshEl.innerHTML;
    if (appliedHtml.get(snapshotKey) === html) continue;
    Idiomorph.morph(oldEl, html, {morphStyle: 'innerHTML'});
    appliedHtml.set(snapshotKey, html);
  }
  return false;
}

function syncList(region: LiveRegion, oldContainer: Element, freshContainer: Element): boolean {
  let postponed = false;
  const oldItems = listItems(oldContainer, region.until);
  const oldKeys = listItemKeys(oldItems);
  const oldByKey = new Map<string, Element>();
  for (const [i, item] of oldItems.entries()) oldByKey.set(oldKeys[i], item);

  const freshItems = listItems(freshContainer, region.until);
  const freshKeys = listItemKeys(freshItems);
  const wanted: Array<Element> = [];
  for (const [i, freshItem] of freshItems.entries()) {
    const key = freshKeys[i];
    const snapshotKey = `${region.selector} ${key}`;
    const html = freshItem.outerHTML;
    const oldItem = oldByKey.get(key);
    oldByKey.delete(key);
    if (oldItem && appliedHtml.get(snapshotKey) === html) {
      wanted.push(oldItem);
    } else if (oldItem && isUserBusyIn(oldItem, region)) {
      wanted.push(oldItem);
      postponed = true;
    } else {
      const item = document.importNode(freshItem, true);
      if (oldItem) {
        oldItem.replaceWith(item);
      } else {
        flashInserted(item);
      }
      appliedHtml.set(snapshotKey, html);
      wanted.push(item);
      changeCount++;
    }
  }

  // what is left was removed on the server
  for (const [key, oldItem] of oldByKey) {
    if (isUserBusyIn(oldItem, region)) {
      postponed = true;
      continue;
    }
    oldItem.remove();
    appliedHtml.delete(`${region.selector} ${key}`);
  }

  // put the items in the server's order, only touching the ones that are new or out of place
  let ref = oldContainer.firstElementChild;
  for (const item of wanted) {
    if (item === ref) {
      ref = ref.nextElementSibling;
    } else {
      oldContainer.insertBefore(item, ref);
    }
  }
  return postponed;
}

function syncRegion(region: LiveRegion, freshDoc: Document): boolean {
  if (region.type === 'morph-each') return syncMorphEach(region, freshDoc);
  const oldEl = document.querySelector(region.selector);
  const freshEl = freshDoc.querySelector(region.selector);
  if (!oldEl || !freshEl) return false; // the region appeared or went away: that needs a real reload
  if (region.type === 'list') return syncList(region, oldEl, freshEl);
  if (region.type === 'replace') return syncReplace(region, oldEl, freshEl);
  return syncMorph(region, oldEl, freshEl);
}

// Remember how the server rendered the page we are looking at, before scripts change it.
function snapshotPage(page: LivePage) {
  for (const region of page.regions) {
    if (region.type === 'morph-each') {
      for (const el of document.querySelectorAll(region.selector)) {
        appliedHtml.set(`${region.selector}@${el.getAttribute(region.key!)}`, el.innerHTML);
      }
      continue;
    }
    const el = document.querySelector(region.selector);
    if (!el) continue;
    if (region.type === 'list') {
      const items = listItems(el, region.until);
      const keys = listItemKeys(items);
      for (const [i, item] of items.entries()) appliedHtml.set(`${region.selector} ${keys[i]}`, item.outerHTML);
    } else {
      appliedHtml.set(region.selector, el.outerHTML);
    }
  }
}

const syncDelay = 400; // gathers the burst of events one action causes, and lets the server finish it
const busyRecheckDelay = 2000;
let syncTimer: ReturnType<typeof setTimeout> | undefined;
let syncRunning = false;
let syncWanted = false;
let reloadNeeded = false;

function scheduleSync(delay: number = syncDelay) {
  syncWanted = true;
  if (syncTimer !== undefined || document.hidden) return; // a hidden page catches up when it is shown again
  syncTimer = setTimeout(runSync, delay);
}

async function runSync() {
  syncTimer = undefined;
  if (!livePage || reloadNeeded || document.hidden) return;
  if (syncRunning) return; // the running one schedules the next
  syncRunning = true;
  syncWanted = false;
  let postponed = false;
  try {
    postponed = await syncPage(livePage);
  } catch (err) {
    console.error('live update failed', err);
  } finally {
    syncRunning = false;
  }
  if (syncWanted) {
    scheduleSync();
  } else if (postponed) {
    waitUntilIdle();
  }
}

// Something could not be updated because the user is working there: look again when they are done.
let idleTimer: ReturnType<typeof setInterval> | undefined;

function waitUntilIdle() {
  if (idleTimer !== undefined) return;
  idleTimer = setInterval(() => {
    if (isUserBusyOnPage()) return;
    clearInterval(idleTimer);
    idleTimer = undefined;
    scheduleSync(0);
  }, busyRecheckDelay);
}

function isUserBusyOnPage(): boolean {
  for (const region of livePage!.regions) {
    if (region.type === 'morph-each') continue;
    const el = document.querySelector(region.selector);
    if (!el) continue;
    if (region.type === 'list') {
      if (listItems(el, region.until).some((item) => isUserBusyIn(item, region))) return true;
    } else if (isUserBusyIn(el, region)) {
      return true;
    }
  }
  return false;
}

async function syncPage(page: LivePage): Promise<boolean> {
  const url = window.location.href;
  const resp = await GET(url);
  // signed out, moved or deleted: stop updating, the next navigation shows what happened
  if (!resp.ok || resp.redirected) {
    reloadNeeded = true;
    return false;
  }
  const text = await resp.text();
  if (window.location.href !== url) return false; // the page moved on while we were fetching
  const freshDoc = new DOMParser().parseFromString(text, 'text/html');
  if (!freshDoc.querySelector(page.selector)) {
    reloadNeeded = true;
    return false;
  }
  let postponed = false;
  const changeCountBefore = changeCount;
  for (const region of page.regions) {
    try {
      if (syncRegion(region, freshDoc)) postponed = true;
    } catch (err) {
      console.error(`live update of "${region.selector}" failed`, err);
    }
  }
  if (changeCount !== changeCountBefore) page.afterChange?.();
  document.documentElement.setAttribute('data-live-synced', String(Date.now()));
  return postponed;
}

// Called before any other init function, so the snapshot is of the page as the server rendered it.
export function initLiveUpdates() {
  if (!document.querySelector('.notification_count')) return; // only signed-in users have the event channel
  livePage = livePages.find((page) => document.querySelector(page.selector));
  if (!livePage) return;

  pageContext.repoId = Number(window.config.pageData.liveRepoId) || 0;
  pageContext.issueIndex = parseIssuePageInfo().issueNumber || 0;
  snapshotPage(livePage);

  if (livePage.regions.some((region) => region.frozenByInteraction)) {
    for (const eventName of ['focusin', 'mousedown', 'keydown', 'input']) {
      document.addEventListener(eventName, (e) => {
        for (const region of livePage!.regions) {
          if (!region.frozenByInteraction) continue;
          const el = (e.target as Element).closest?.(region.selector);
          if (el) interacted.add(el);
        }
      }, {capture: true});
    }
  }

  onUserEvent('repo-activity', (msg) => {
    if (livePage!.wants(msg.eventData, pageContext)) scheduleSync();
  });
  // events sent while the connection was down are lost, so catch up once it is back
  let connectedBefore = false;
  onUserEvent('worker-connected', () => {
    if (connectedBefore) scheduleSync();
    connectedBefore = true;
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && syncWanted) scheduleSync(0);
  });
}
