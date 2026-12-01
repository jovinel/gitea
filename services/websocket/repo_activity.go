// Copyright 2026 The Gitea Authors. All rights reserved.
// SPDX-License-Identifier: MIT

package websocket

import (
	"bytes"
	"context"
	"strconv"
	"time"

	actions_model "gitea.dev/models/actions"
	git_model "gitea.dev/models/git"
	issues_model "gitea.dev/models/issues"
	access_model "gitea.dev/models/perm/access"
	repo_model "gitea.dev/models/repo"
	"gitea.dev/models/unit"
	user_model "gitea.dev/models/user"
	"gitea.dev/modules/git"
	"gitea.dev/modules/log"
	"gitea.dev/modules/repository"
	"gitea.dev/services/pubsub"
)

// Live page updates: every change in a repository publishes a small "repo-activity" event.
// It only says where something changed (repository, kind, issue number), never what, so the
// browser re-fetches the page it is showing and gets exactly what its user may see.

const eventRepoActivity = "repo-activity" // keep in sync with web_src/js/types.ts

// kinds of repo activity, keep in sync with web_src/js/types.ts
const (
	repoActivityIssue   = "issue"
	repoActivityPull    = "pull"
	repoActivityCode    = "code"
	repoActivityStatus  = "status"
	repoActivityRelease = "release"
	repoActivityWiki    = "wiki"
	repoActivityActions = "actions"
)

type repoActivityData struct {
	RepoID int64  `json:"repoId"`
	Kind   string `json:"kind"`
	Index  int64  `json:"index,omitzero"` // issue or pull request number
}

// publishRepoActivity sends the event to every WebSocket connection, each of which drops it
// unless its user can read unitType of the repository.
// The broker payload is "<repoID> <unitType>\n<client JSON>".
func publishRepoActivity(repoID int64, unitType unit.Type, kind string, index int64) {
	if repoID <= 0 || !pubsub.DefaultBroker.HasTopicSubscribers(pubsub.RepoActivityTopic) {
		return
	}
	event := makeEventMessage(eventRepoActivity, strconv.FormatInt(repoID, 10)+" "+strconv.Itoa(int(unitType)), repoActivityData{repoID, kind, index})
	if event != nil {
		pubsub.DefaultBroker.Publish(pubsub.RepoActivityTopic, event)
	}
}

func publishIssueActivity(issue *issues_model.Issue) {
	if issue == nil {
		return
	}
	if issue.IsPull {
		publishRepoActivity(issue.RepoID, unit.TypePullRequests, repoActivityPull, issue.Index)
	} else {
		publishRepoActivity(issue.RepoID, unit.TypeIssues, repoActivityIssue, issue.Index)
	}
}

func publishPullActivity(pr *issues_model.PullRequest) {
	if pr != nil {
		publishRepoActivity(pr.BaseRepoID, unit.TypePullRequests, repoActivityPull, pr.Index)
	}
}

func publishCommentActivity(ctx context.Context, c *issues_model.Comment) {
	if c == nil {
		return
	}
	if !pubsub.DefaultBroker.HasTopicSubscribers(pubsub.RepoActivityTopic) {
		return // skip the issue lookup when nobody listens
	}
	if err := c.LoadIssue(ctx); err != nil {
		log.Error("websocket: load issue of comment %d: %v", c.ID, err)
		return
	}
	publishIssueActivity(c.Issue)
}

func publishCodeActivity(repo *repo_model.Repository) {
	if repo != nil {
		publishRepoActivity(repo.ID, unit.TypeCode, repoActivityCode, 0)
	}
}

// PublishIssueActivity is for issue changes that have no notifier hook, e.g. reactions.
func PublishIssueActivity(issue *issues_model.Issue) {
	publishIssueActivity(issue)
}

// repoAccessCacheTTL bounds how long a connection keeps receiving events of a repository
// after its user lost access to it.
const repoAccessCacheTTL = time.Minute

type repoAccessEntry struct {
	perm    access_model.Permission
	ok      bool
	expires time.Time
}

// RepoActivityFilter decides, for one WebSocket connection, which repo-activity events its
// user may receive. It is not safe for concurrent use.
type RepoActivityFilter struct {
	user  *user_model.User
	cache map[int64]repoAccessEntry
}

func NewRepoActivityFilter(user *user_model.User) *RepoActivityFilter {
	return &RepoActivityFilter{user: user, cache: map[int64]repoAccessEntry{}}
}

// EventFor returns the client JSON of a broker payload, or nil if the user must not get it.
func (f *RepoActivityFilter) EventFor(ctx context.Context, brokerPayload []byte) []byte {
	target, eventData, ok := bytes.Cut(brokerPayload, []byte("\n"))
	if !ok {
		return nil
	}
	repoStr, unitStr, ok := bytes.Cut(target, []byte(" "))
	if !ok {
		return nil
	}
	repoID, err1 := strconv.ParseInt(string(repoStr), 10, 64)
	unitType, err2 := strconv.Atoi(string(unitStr))
	if err1 != nil || err2 != nil {
		return nil
	}
	if !f.canRead(ctx, repoID, unit.Type(unitType)) {
		return nil
	}
	return eventData
}

func (f *RepoActivityFilter) canRead(ctx context.Context, repoID int64, unitType unit.Type) bool {
	now := time.Now()
	entry, cached := f.cache[repoID]
	if !cached || now.After(entry.expires) {
		entry = repoAccessEntry{expires: now.Add(repoAccessCacheTTL)}
		repo, err := repo_model.GetRepositoryByID(ctx, repoID)
		if err == nil {
			entry.perm, err = access_model.GetDoerRepoPermission(ctx, repo, f.user)
		}
		if err != nil {
			if !repo_model.IsErrRepoNotExist(err) {
				log.Error("websocket: repo %d permission of user %d: %v", repoID, f.user.ID, err)
			}
		} else {
			entry.ok = true
		}
		if len(f.cache) >= 256 { // a connection rarely sees many repositories; don't let it grow forever
			clear(f.cache)
		}
		f.cache[repoID] = entry
	}
	return entry.ok && entry.perm.CanRead(unitType)
}

// ---- notifier hooks ----

func (n *wsNotifier) NewIssue(ctx context.Context, issue *issues_model.Issue, mentions []*user_model.User) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeStatus(ctx context.Context, doer *user_model.User, commitID string, issue *issues_model.Issue, actionComment *issues_model.Comment, closeOrReopen bool) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) DeleteIssue(ctx context.Context, doer *user_model.User, issue *issues_model.Issue) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeMilestone(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, oldMilestoneID int64) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeAssignee(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, assignee *user_model.User, removed bool, comment *issues_model.Comment) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) PullRequestReviewRequest(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, reviewer *user_model.User, isRequest bool, comment *issues_model.Comment) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeContent(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, oldContent string) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueClearLabels(ctx context.Context, doer *user_model.User, issue *issues_model.Issue) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeTitle(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, oldTitle string) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeRef(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, oldRef string) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) IssueChangeLabels(ctx context.Context, doer *user_model.User, issue *issues_model.Issue, addedLabels, removedLabels []*issues_model.Label) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) CreateIssueComment(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, issue *issues_model.Issue, comment *issues_model.Comment, mentions []*user_model.User) {
	publishIssueActivity(issue)
}

func (n *wsNotifier) UpdateComment(ctx context.Context, doer *user_model.User, c *issues_model.Comment, oldContent string) {
	publishCommentActivity(ctx, c)
}

func (n *wsNotifier) DeleteComment(ctx context.Context, doer *user_model.User, c *issues_model.Comment) {
	publishCommentActivity(ctx, c)
}

func (n *wsNotifier) NewPullRequest(ctx context.Context, pr *issues_model.PullRequest, mentions []*user_model.User) {
	publishPullActivity(pr)
}

func (n *wsNotifier) MergePullRequest(ctx context.Context, doer *user_model.User, pr *issues_model.PullRequest) {
	publishPullActivity(pr)
}

func (n *wsNotifier) AutoMergePullRequest(ctx context.Context, doer *user_model.User, pr *issues_model.PullRequest) {
	publishPullActivity(pr)
}

func (n *wsNotifier) PullRequestSynchronized(ctx context.Context, doer *user_model.User, pr *issues_model.PullRequest, before, after string) {
	publishPullActivity(pr)
}

func (n *wsNotifier) PullRequestReview(ctx context.Context, pr *issues_model.PullRequest, review *issues_model.Review, comment *issues_model.Comment, mentions []*user_model.User) {
	publishPullActivity(pr)
}

func (n *wsNotifier) PullRequestCodeComment(ctx context.Context, pr *issues_model.PullRequest, comment *issues_model.Comment, mentions []*user_model.User) {
	publishPullActivity(pr)
}

func (n *wsNotifier) PullRequestChangeTargetBranch(ctx context.Context, doer *user_model.User, pr *issues_model.PullRequest, oldBranch string) {
	publishPullActivity(pr)
}

func (n *wsNotifier) PullRequestPushCommits(ctx context.Context, doer *user_model.User, pr *issues_model.PullRequest, comment *issues_model.Comment) {
	publishPullActivity(pr)
}

func (n *wsNotifier) PullReviewDismiss(ctx context.Context, doer *user_model.User, review *issues_model.Review, comment *issues_model.Comment) {
	publishCommentActivity(ctx, comment)
}

func (n *wsNotifier) PushCommits(ctx context.Context, pusher *user_model.User, repo *repo_model.Repository, opts *repository.PushUpdateOptions, commits *repository.PushCommits) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) CreateRef(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, refFullName git.RefName, refID string) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) DeleteRef(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, refFullName git.RefName) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) SyncPushCommits(ctx context.Context, pusher *user_model.User, repo *repo_model.Repository, opts *repository.PushUpdateOptions, commits *repository.PushCommits) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) SyncCreateRef(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, refFullName git.RefName, refID string) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) SyncDeleteRef(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, refFullName git.RefName) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) ChangeDefaultBranch(ctx context.Context, repo *repo_model.Repository) {
	publishCodeActivity(repo)
}

func (n *wsNotifier) CreateCommitStatus(ctx context.Context, repo *repo_model.Repository, commit *repository.PushCommit, sender *user_model.User, status *git_model.CommitStatus) {
	if repo != nil {
		publishRepoActivity(repo.ID, unit.TypeCode, repoActivityStatus, 0)
	}
}

func (n *wsNotifier) NewRelease(ctx context.Context, rel *repo_model.Release) {
	publishRepoActivity(rel.RepoID, unit.TypeReleases, repoActivityRelease, 0)
}

func (n *wsNotifier) UpdateRelease(ctx context.Context, doer *user_model.User, rel *repo_model.Release) {
	publishRepoActivity(rel.RepoID, unit.TypeReleases, repoActivityRelease, 0)
}

func (n *wsNotifier) DeleteRelease(ctx context.Context, doer *user_model.User, rel *repo_model.Release) {
	publishRepoActivity(rel.RepoID, unit.TypeReleases, repoActivityRelease, 0)
}

func (n *wsNotifier) NewWikiPage(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, page, comment string) {
	publishRepoActivity(repo.ID, unit.TypeWiki, repoActivityWiki, 0)
}

func (n *wsNotifier) EditWikiPage(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, page, comment string) {
	publishRepoActivity(repo.ID, unit.TypeWiki, repoActivityWiki, 0)
}

func (n *wsNotifier) DeleteWikiPage(ctx context.Context, doer *user_model.User, repo *repo_model.Repository, page string) {
	publishRepoActivity(repo.ID, unit.TypeWiki, repoActivityWiki, 0)
}

func (n *wsNotifier) WorkflowRunStatusUpdate(ctx context.Context, repo *repo_model.Repository, sender *user_model.User, run *actions_model.ActionRun) {
	if repo != nil {
		publishRepoActivity(repo.ID, unit.TypeActions, repoActivityActions, 0)
	}
}

func (n *wsNotifier) WorkflowJobStatusUpdate(ctx context.Context, repo *repo_model.Repository, sender *user_model.User, job *actions_model.ActionRunJob, task *actions_model.ActionTask) {
	if repo != nil {
		publishRepoActivity(repo.ID, unit.TypeActions, repoActivityActions, 0)
	}
}
