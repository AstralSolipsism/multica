package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func callStarPrompt(t *testing.T, userID, action string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/me/star-prompt/"+action, nil)
	req.Header.Set("X-User-ID", userID)
	w := httptest.NewRecorder()
	switch action {
	case "claim":
		testHandler.ClaimStarPromptShowing(w, req)
	case "starred":
		testHandler.MarkStarPromptStarred(w, req)
	case "dismiss":
		testHandler.DismissStarPrompt(w, req)
	default:
		t.Fatalf("unknown action %q", action)
	}
	return w
}

func starPromptUser(t *testing.T, email string, accountAgeDays int) string {
	t.Helper()
	userID := newWaitlistTestUser(t, email)
	if _, err := testPool.Exec(context.Background(),
		`UPDATE "user" SET created_at = now() - make_interval(days => $2) WHERE id = $1`,
		userID, accountAgeDays,
	); err != nil {
		t.Fatalf("backdate user: %v", err)
	}
	return userID
}

func storedStarPromptShownCount(t *testing.T, userID string) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT star_prompt_shown_count FROM "user" WHERE id = $1`, userID,
	).Scan(&n); err != nil {
		t.Fatalf("lookup user: %v", err)
	}
	return n
}

func TestLabrastroStarPromptDisabled(t *testing.T) {
	for _, age := range []int{1, 4, 365} {
		userID := starPromptUser(t, fmt.Sprintf("star-prompt-disabled-%d@test.invalid", age), age)
		for _, env := range []string{"", "false", "true"} {
			t.Setenv("DISABLE_STAR_PROMPT", env)
			if w := callStarPrompt(t, userID, "claim"); w.Code != http.StatusConflict {
				t.Fatalf("claim = %d: %s", w.Code, w.Body.String())
			}
			for _, action := range []string{"starred", "dismiss"} {
				var user UserResponse
				w := callStarPrompt(t, userID, action)
				if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &user) != nil || user.StarPromptShownCount < starPromptMaxShowings {
					t.Fatalf("%s: legacy client could show the prompt: %d %s", action, w.Code, w.Body.String())
				}
				if n := storedStarPromptShownCount(t, userID); n != 0 || user.StarPromptLastShownAt != nil || user.StarPromptStarredAt != nil {
					t.Fatalf("%s: disabled prompt changed stored bookkeeping", action)
				}
			}
		}
	}
}

func TestGetMeAlwaysSerializesStarPromptCount(t *testing.T) {
	userID := newWaitlistTestUser(t, "star-prompt-getme@multica.ai")

	req := httptest.NewRequest("GET", "/api/me", nil)
	req.Header.Set("X-User-ID", userID)
	w := httptest.NewRecorder()
	testHandler.GetMe(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got, ok := raw["star_prompt_shown_count"]; !ok || string(got) != "3" {
		t.Fatalf("star_prompt_shown_count must be present and exhausted for a fresh user, got %s (present=%v)", got, ok)
	}
}

// The star prompt counts an agent's finished issues by lifecycle category, so
// a workspace that finishes work in a custom done status still qualifies.
func TestListIssuesCountsAgentDoneCategoryIncludingCustomStatuses(t *testing.T) {
	ctx := context.Background()
	suffix := time.Now().UnixNano()
	customKey := fmt.Sprintf("shipped_%d", suffix)
	agentID := uuid.NewString()

	if _, err := testPool.Exec(ctx, `
		INSERT INTO issue_status (workspace_id, key, name, description, category, color, position)
		VALUES ($1, $2, 'Shipped', '', 'done', '#00aa00', 1)
	`, testWorkspaceID, customKey); err != nil {
		t.Fatalf("create custom status: %v", err)
	}
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), testutil.DeleteIssuesWhere(`assignee_id = $1`), agentID)
		_, _ = testPool.Exec(context.Background(), `DELETE FROM issue_status WHERE workspace_id = $1 AND key = $2`, testWorkspaceID, customKey)
	})

	var firstNumber int
	if err := testPool.QueryRow(ctx, `
		UPDATE workspace
		SET issue_counter = GREATEST(
			issue_counter,
			(SELECT COALESCE(MAX(number), 0) FROM issue WHERE workspace_id = $1)
		) + 4
		WHERE id = $1
		RETURNING issue_counter - 3
	`, testWorkspaceID).Scan(&firstNumber); err != nil {
		t.Fatalf("reserve issue numbers: %v", err)
	}
	if _, err := testPool.Exec(ctx, `
		INSERT INTO issue (workspace_id, title, status, priority, creator_type, creator_id, assignee_type, assignee_id, position, number)
		VALUES
			($1, 'built-in done', 'done',      'none', 'member', $3, 'agent', $4, 1, $5),
			($1, 'custom done',   $2,          'none', 'member', $3, 'agent', $4, 2, $5 + 1),
			($1, 'cancelled',     'cancelled', 'none', 'member', $3, 'agent', $4, 3, $5 + 2),
			($1, 'in review',     'in_review', 'none', 'member', $3, 'agent', $4, 4, $5 + 3)
	`, testWorkspaceID, customKey, testUserID, agentID, firstNumber); err != nil {
		t.Fatalf("seed issues: %v", err)
	}

	path := fmt.Sprintf("/api/issues?workspace_id=%s&status_categories=done&assignee_filters=agent:%s&limit=1",
		testWorkspaceID, agentID)
	w := httptest.NewRecorder()
	testHandler.ListIssues(w, newRequest("GET", path, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("ListIssues: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp struct {
		Total int64 `json:"total"`
	}
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode list response: %v", err)
	}
	if resp.Total != 2 {
		t.Fatalf("done-category total = %d, want 2 (built-in done + custom done)", resp.Total)
	}
}
