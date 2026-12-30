package handler

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/inboxread"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type getWorkspaceCounter struct {
	db.DBTX
	reads atomic.Int32
}

func (c *getWorkspaceCounter) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	if strings.Contains(sql, "name: GetWorkspace") {
		c.reads.Add(1)
	}
	return c.DBTX.QueryRow(ctx, sql, args...)
}

func TestListInboxAdmissionRejectionSkipsIssuePrefixQuery(t *testing.T) {
	obs := &getWorkspaceCounter{DBTX: testPool}
	h := *testHandler
	h.Queries = db.New(obs)
	h.InboxReads = inboxread.New(inboxread.Config{Concurrency: 1, QueueWait: time.Millisecond})

	// Sanity check: admitted requests execute getIssuePrefix via GetWorkspace.
	for _, path := range []string{"/api/inbox", "/api/inbox?view=grouped"} {
		obs.reads.Store(0)
		testutil.Call(t, inboxWorkspaceHandler(h.ListInbox), inboxRequest(http.MethodGet, path, testWorkspaceID)).Want(http.StatusOK)
		if got := obs.reads.Load(); got != 1 {
			t.Fatalf("admitted %s: GetWorkspace reads = %d, want 1", path, got)
		}
	}

	// Saturate admission capacity; neither flat nor grouped ListInbox may run
	// the workspace issue-prefix query before runInboxRead admits the request.
	started, finish, result := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		result <- h.InboxReads.Run(context.Background(), "list", testPool, func(context.Context, pgx.Tx) error {
			close(started)
			<-finish
			return nil
		})
	}()
	<-started
	defer func() {
		close(finish)
		if err := <-result; err != nil {
			t.Error(err)
		}
	}()

	for _, path := range []string{"/api/inbox", "/api/inbox?view=grouped"} {
		t.Run(path, func(t *testing.T) {
			obs.reads.Store(0)
			rec := testutil.Call(t, inboxWorkspaceHandler(h.ListInbox), inboxRequest(http.MethodGet, path, testWorkspaceID)).Want(http.StatusServiceUnavailable)
			if rec.Header().Get("Retry-After") != "1" {
				t.Fatal("missing Retry-After")
			}
			if got := obs.reads.Load(); got != 0 {
				t.Fatalf("rejected %s executed %d GetWorkspace (issue_prefix) queries before admission", path, got)
			}
		})
	}
}

func TestAllInboxReadHandlersShareCapacityLabrastro(t *testing.T) {
	h := *testHandler
	h.InboxReads = inboxread.New(inboxread.Config{Concurrency: 1, QueueWait: time.Millisecond})
	started, finish, result := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		result <- h.InboxReads.Run(context.Background(), "summary", testPool, func(context.Context, pgx.Tx) error { close(started); <-finish; return nil })
	}()
	<-started
	defer func() {
		close(finish)
		if err := <-result; err != nil {
			t.Error(err)
		}
	}()
	for _, endpoint := range []struct {
		path    string
		handler http.HandlerFunc
	}{
		{"/api/inbox?view=grouped", h.ListInbox},
		{"/api/inbox/unread-count", h.CountUnreadInbox},
		{"/api/inbox/unread-summary", h.UnreadInboxSummary},
		{"/api/inbox/snoozed", h.ListSnoozedInbox},
		{"/api/inbox/archived", h.ListArchivedInbox},
		{"/api/inbox/archived/page", h.ListArchivedInboxPage},
		{"/api/inbox/archived/facets", h.GetArchivedInboxFacets},
	} {
		t.Run(endpoint.path, func(t *testing.T) {
			rec := testutil.Call(t, inboxWorkspaceHandler(endpoint.handler), inboxRequest(http.MethodGet, endpoint.path, testWorkspaceID)).Want(http.StatusServiceUnavailable)
			if rec.Header().Get("Retry-After") != "1" {
				t.Fatal("missing Retry-After")
			}
		})
	}
}
