// Copyright 2026 The Gitea Authors. All rights reserved.
// SPDX-License-Identifier: MIT

package pubsub

// RepoActivityTopic carries "something changed in a repository" events for every repository.
// Each WebSocket connection subscribes to it and only forwards the events its user may read.
const RepoActivityTopic = "repo-activity"
