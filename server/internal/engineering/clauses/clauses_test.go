package clauses

import (
	"slices"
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
		if got, err := h.Activate(rule, true, counts[0], counts[1]); err == nil || got != h {
			t.Fatal("premature activation", counts)
		}
	}
	if got, err := h.Activate(rule, false, 2, 2); err != nil || got != (Heads{Effective: "v2"}) {
		t.Fatal(got, err)
	}
	if got, err := h.Activate("manual_decider", false, 2, 2); err == nil || got != h {
		t.Fatal("automatic activation of manual rule")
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
