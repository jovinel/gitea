// Copyright 2026 The Gitea Authors. All rights reserved.
// SPDX-License-Identifier: MIT

package websocket

import (
	"testing"

	"gitea.dev/models/unit"
	"gitea.dev/services/pubsub"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPublishRepoActivity(t *testing.T) {
	defer func(old pubsub.Broker) { pubsub.DefaultBroker = old }(pubsub.DefaultBroker)
	pubsub.DefaultBroker = pubsub.NewMemoryBroker()

	publishRepoActivity(7, unit.TypeIssues, repoActivityIssue, 3) // nobody listens: must not block or panic

	ch, cancel := pubsub.DefaultBroker.Subscribe(pubsub.RepoActivityTopic)
	defer cancel()

	publishRepoActivity(0, unit.TypeIssues, repoActivityIssue, 3) // not a repository
	assert.Empty(t, ch)

	publishRepoActivity(7, unit.TypeIssues, repoActivityIssue, 3)
	require.Len(t, ch, 1)
	// the header tells each connection what its user must be able to read, the rest goes to the browser
	assert.Equal(t, "7 2\n"+`{"eventType":"repo-activity","eventData":{"repoId":7,"kind":"issue","index":3}}`, string(<-ch))

	publishRepoActivity(7, unit.TypeCode, repoActivityCode, 0)
	require.Len(t, ch, 1)
	assert.Equal(t, "7 1\n"+`{"eventType":"repo-activity","eventData":{"repoId":7,"kind":"code"}}`, string(<-ch))
}

func TestRepoActivityFilterRejectsMalformedPayloads(t *testing.T) {
	f := NewRepoActivityFilter(nil)
	for _, payload := range []string{"", "no newline", "\n{}", "7\n{}", "x 2\n{}", "7 y\n{}"} {
		assert.Nil(t, f.EventFor(t.Context(), []byte(payload)), "payload %q", payload)
	}
}
