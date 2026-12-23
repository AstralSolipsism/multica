package handler

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestSearchChatSessions(t *testing.T) {
	private, _, member := privateAgentTestFixture(t)
	agent := createHandlerTestAgent(t, "Chat search", []byte("[]"))
	mine := testutil.Cols{"creator_id": member}
	active := dbfx.ChatSession(t, agent, mine)
	archived := dbfx.ChatSession(t, agent, testutil.Cols{"creator_id": member, "status": "archived"})
	message := func(session, kind, text string) {
		t.Helper()
		dbfx.Insert(t, "chat_message", testutil.Cols{
			"chat_session_id": session, "role": "assistant", "message_kind": kind, "content": text,
		})
	}
	const phrase = "发布 Release_50%"
	message(active, "message", "old "+phrase)
	message(active, "message", strings.Repeat("前", 800)+"最新 "+phrase+strings.Repeat("后", 800))
	message(active, "message", "unrelated")
	message(archived, "message", "Release_50% 预定周五发布")
	message(dbfx.ChatSession(t, agent), "message", phrase)
	message(dbfx.ChatSession(t, private, mine), "message", phrase)
	builder := dbfx.Agent(t, "Builder", "", testutil.Cols{"kind": "system", "owner_id": member})
	message(dbfx.ChatSession(t, builder, mine), "message", phrase)
	other := dbfx.Workspace(t, "Other", "chat-search-other")
	message(dbfx.ChatSession(t, agent, testutil.Cols{"workspace_id": other, "creator_id": member}), "message", phrase)
	message(dbfx.ChatSession(t, agent, mine), "message", "发布 ReleaseX500")
	hidden := dbfx.ChatSession(t, agent, mine)
	for _, kind := range []string{"channel_command", "onboarding_kickoff", "hidden_context", "wakeup", "no_response"} {
		message(hidden, kind, phrase)
	}
	search := func(limit string) []SearchChatResponse {
		t.Helper()
		path := "/api/chat/sessions/search?q=" + url.QueryEscape(strings.ToLower(phrase)) + "&limit=" + limit
		req := chatPendingCtxAs(t, newRequestAs(member, http.MethodGet, path, nil), member)
		var out struct{ Chats []SearchChatResponse }
		testutil.Call(t, testHandler.SearchChatSessions, req).Want(http.StatusOK).JSON(&out)
		return out.Chats
	}
	hits := search("10")
	if len(hits) != 2 || hits[0].ID != archived || hits[0].Status != "archived" || hits[1].ID != active {
		t.Fatalf("expected only the member's visible chats, latest match first: %+v", hits)
	}
	if got := hits[1].MatchedSnippet; !strings.Contains(got, "最新 "+phrase) || len([]rune(got)) > 150 {
		t.Fatalf("expected a centered excerpt of the latest match, got %q", got)
	}
	if limited := search("1"); len(limited) != 1 || limited[0].ID != archived {
		t.Fatalf("unexpected limited results: %+v", limited)
	}
}

func TestSearchChatSessionsCancellationAndTimeout(t *testing.T) {
	dbfx.Agent(t, "Search errors", testRuntimeID)
	for _, status := range []int{499, http.StatusServiceUnavailable} {
		req := chatPendingCtxAs(t, newRequest("GET", "/api/chat/sessions/search?q=needle", nil), testUserID)
		ctx, cancel := context.WithCancel(req.Context())
		tx := searchFailureTx{err: &pgconn.PgError{Code: "57014"}}
		if status == 499 {
			tx.cancel = cancel
		}
		h := *testHandler
		h.TxStarter = searchFailureTxStarter{tx: tx}
		res := testutil.Call(t, h.SearchChatSessions, req.WithContext(ctx)).Want(status)
		cancel()
		if status == 499 && res.Body.Len() != 0 {
			t.Fatalf("disconnected search wrote a body: %s", res.Body.String())
		}
	}
}
