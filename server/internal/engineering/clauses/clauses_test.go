package clauses

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestClauseLineageAndDualState(t *testing.T) {
	for _, tc := range []struct {
		to   []string
		want []Edge
	}{
		{[]string{"a"}, []Edge{{"moved", "a"}, {"renamed", "a"}}},
		{[]string{"b", "c"}, []Edge{{"split", "b"}, {"split", "c"}}},
		{[]string{"b"}, []Edge{{"superseded", "b"}}},
		{nil, []Edge{{"deleted", ""}}},
	} {
		got, err := Lineage("a", true, true, tc.to)
		if err != nil || !slices.Equal(got, tc.want) {
			t.Fatalf("successors %v: %v, %v", tc.to, got, err)
		}
	}
	h := Heads{Effective: "v1", Pending: "v2"}
	if h.Target(true) != "v2" || h.Target(false) != "v1" {
		t.Fatal("pending leaked or unavailable for acceptance")
	}
	const rule = "on_bound_issues_done"
	for _, counts := range [][2]int{{0, 0}, {2, 1}} {
		p := Progress{Changes: counts[0], Done: counts[1]}
		p.Evaluate(rule, nil)
		if got, err := h.Activate(rule, true, p); err == nil || got != h {
			t.Fatal("premature activation", counts)
		}
	}
	p := Progress{Changes: 2, Done: 2}
	p.Evaluate(rule, nil)
	if got, err := h.Activate(rule, false, p); err != nil || got != (Heads{Effective: "v2"}) {
		t.Fatal(got, err)
	}
	if got, err := h.Activate("manual_decider", false, p); err == nil || got != h {
		t.Fatal("automatic activation of manual rule")
	}
}

func TestClauseRequiredIssues(t *testing.T) {
	for _, raw := range []string{`{"required_issue_ids":[]}`, `{"required_issue_ids":null}`} {
		if json.Unmarshal([]byte(raw), &Scope{}) == nil {
			t.Fatal("empty requirement accepted", raw)
		}
	}
	a, c := pgtype.UUID{Valid: true, Bytes: [16]byte{1}}, pgtype.UUID{Valid: true, Bytes: [16]byte{2}}
	scope := Scope{Kind: "bound_issues", IssueIDs: []pgtype.UUID{a, c}, Required: RequiredIssues{a, c}}
	var progress Progress
	progress.Count(&scope, a, true)
	progress.Evaluate("manual_decider", scope.Required)
	if progress.CanActivate || progress.Missing != 1 || progress.Waiting != 0 || !progress.Bound[a.String()] {
		t.Fatal(progress)
	}
}

func TestSectionIdentity(t *testing.T) {
	a := Sections("one", "## [BR-4] First\nrule\n### Child\nold\n")
	b := Sections("two", "## [BR-4] First\nrule\n### Child\nnew\n~~~\n## fake\n~~~")
	if len(a) != 2 || len(b) != 2 || a[0].Key != "BR-4" || b[0].Key != a[0].Key || a[0].Hash != b[0].Hash || a[1].Hash == b[1].Hash {
		t.Fatal(a, b)
	}
}

func TestScopeAndLineageBoundaries(t *testing.T) {
	id := pgtype.UUID{Valid: true, Bytes: [16]byte{1}}
	other := pgtype.UUID{Valid: true, Bytes: [16]byte{2}}
	now := time.Now()
	for _, tc := range []struct {
		scope     Scope
		issue     pgtype.UUID
		milestone string
		created   time.Time
		want      bool
	}{
		{Scope{Kind: "bound_issues", IssueIDs: []pgtype.UUID{id}}, id, "", now, true},
		{Scope{Kind: "bound_issues", IssueIDs: []pgtype.UUID{id}}, other, "", now, false},
		{Scope{Kind: "milestone", Milestone: "M1"}, other, "M1", now, true},
		{Scope{Kind: "milestone", Milestone: "M1"}, id, "1", now, true},
		{Scope{Kind: "milestone", Milestone: "1"}, id, "M1", now, true},
		{Scope{Kind: "milestone", Milestone: "M0"}, id, "M0", now, false},
		{Scope{Kind: "milestone", Milestone: "M1"}, id, "", now, false},
		{Scope{Kind: "milestone", Milestone: "M1"}, id, "M2", now, false},
		{Scope{Kind: "new_issues"}, id, "", now, true},
		{Scope{Kind: "new_issues"}, id, "", now.Add(-time.Second), false},
		{Scope{}, id, "", now, false},
	} {
		if tc.scope.Applies(tc.issue, tc.milestone, tc.created, now) != tc.want {
			t.Fatal(tc)
		}
	}
	for _, ids := range [][]string{{"a", "b"}, {"b", "b"}} {
		if _, err := Lineage("a", false, false, ids); err == nil {
			t.Fatal(ids)
		}
	}
}

func TestWikiChangeScope(t *testing.T) {
	page := "## [BR-4] Gate\nOld\n### [BR-5] Child\nKeep\n## [BR-6] Next\nAlso keep"
	body, err := ChangeBody("rules", page, "BR-4", "New")
	if err != nil || !strings.Contains(body, "New") || !strings.HasSuffix(body, page[strings.Index(page, "###"):]) {
		t.Fatal(body, err)
	}
	if _, err = ChangeBody("rules", page, "BR-4", "New\n## [BR-7] Injected"); err == nil {
		t.Fatal("accepted an extra clause")
	}
}

func TestDeliveryReceiptOnlyDeduplicatesWithinTarget(t *testing.T) {
	page := "## [BR-4] Gate\n    Old\n### [BR-5] Child\nKeep\n## [BR-6] Next\nAlso keep"
	add := func(section string) string {
		t.Helper()
		got, err := DeliveryReceipt(page, section, "issue", "pr", 12)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	page = add("BR-5")
	child := page[strings.Index(page, "###"):]
	page = add("BR-4")
	if strings.Count(page, "merged PR #12") != 2 || !strings.HasSuffix(page, "    Old\n"+child) || add("BR-4") != page {
		t.Fatal(page)
	}
}

func TestClauseFormattingBoundaries(t *testing.T) {
	for _, tc := range []struct{ before, after, edit string }{
		{"Within 30 minutes.\n\nKeep.", "Within  **30**\nminutes.\r\n\r\n\r\nKeep.", "editorial"},
		{"```quint\nx == 1\n```", "```quint\r\nx == 1\r\n```", "editorial"},
		{"```quint\nx == 1\n```", "```quint\nx == 2\n```", "contract_change"},
		{"[policy](a)", "[policy](b)", "contract_change"},
		{"- A\n  - B", "- A\n  - **B**", "editorial"},
		{"- A\n\n- B", "- **A**\n\n- B", "editorial"},
		{"- A\n  - B", "- A\n- B", "contract_change"},
		{"- [policy](a)", "- [policy](b)", "contract_change"},
		{"- A\n  ```quint\n  x\n  ```", "- A\n  ```quint\n  **x**\n  ```", "contract_change"},
		{"Within 30 minutes.", "Within\n\n30 minutes.", "contract_change"},
	} {
		before := Sections("rules", "## Rule\n"+tc.before)[0]
		after := Sections("rules", "## Rule\n"+tc.after)[0]
		if got := after.EditKind(before, before.Hash, "editorial", false); got != tc.edit {
			t.Errorf("%q -> %q: %s", tc.before, tc.after, got)
		}
	}
}
