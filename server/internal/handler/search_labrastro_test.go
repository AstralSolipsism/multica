package handler

import (
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestBuildSearchQuery_TitleDescScopeDropsComments(t *testing.T) {
	query, _ := buildScopedSearchQuery("foo bar", []string{"foo", "bar"}, 0, false, false, nil, pgtype.UUID{}, true)

	if strings.Contains(query, "comment_matches") || strings.Contains(query, "FROM comment c") {
		t.Fatalf("title_desc scope still scans comments:\n%s", query)
	}
	// The whole statement must be free of cm. references: with multiple terms
	// the eligibility WHERE used to reference cm.comment_term_N even though
	// the comment CTE and LEFT JOIN were dropped, which PostgreSQL rejects
	// with SQLSTATE 42P01 (OL-458 first review #1).
	if strings.Contains(query, "cm.") {
		t.Fatalf("title_desc scope still references the un-joined cm alias:\n%s", query)
	}
	if strings.Contains(query, "THEN 7") || strings.Contains(query, "THEN 8") {
		// statusRank's ELSE 7 legitimately contains "THEN 7" inside its own
		// CASE; check the relevance tiers specifically instead.
		relevance := query[:strings.Index(query, "AS relevance_rank")]
		if strings.Contains(relevance, "THEN 7") || strings.Contains(relevance, "THEN 8") {
			t.Fatalf("title_desc scope keeps the comment relevance tiers:\n%s", query)
		}
	}
	if !strings.Contains(query, "im.title_phrase") || !strings.Contains(query, "im.description_phrase") {
		t.Fatalf("title_desc scope dropped title/description eligibility:\n%s", query)
	}
	const wantMultiTermEligible = "((im.title_term_0 OR im.description_term_0) AND (im.title_term_1 OR im.description_term_1))"
	if !strings.Contains(query, wantMultiTermEligible) {
		t.Fatalf("title_desc scope missing cross-title/description multi-term eligibility %q:\n%s", wantMultiTermEligible, query)
	}

	// Default scope keeps comments.
	all, _ := buildScopedSearchQuery("foo bar", []string{"foo", "bar"}, 0, false, false, nil, pgtype.UUID{}, false)
	for _, anchor := range []string{"comment_matches AS MATERIALIZED", "COALESCE(cm.comment_phrase, FALSE) THEN 7"} {
		if !strings.Contains(all, anchor) {
			t.Fatalf("default scope lost %q:\n%s", anchor, all)
		}
	}
}

func TestBuildSearchQuery_TitleDescScopeMatchSourceFallback(t *testing.T) {
	titleDesc, _ := buildScopedSearchQuery("mul-7", []string{"mul-7"}, 7, true, false, nil, pgtype.UUID{}, true)
	if !strings.Contains(titleDesc, "ELSE 'description'") {
		t.Fatalf("title_desc scope lost the description fallback:\n%s", titleDesc)
	}
	if strings.Contains(titleDesc, "ELSE 'comment'") || strings.Contains(titleDesc, "THEN 'number'") {
		t.Fatalf("title_desc scope must fall back to description without a separate number branch:\n%s", titleDesc)
	}

	all, _ := buildScopedSearchQuery("mul-7", []string{"mul-7"}, 7, true, false, nil, pgtype.UUID{}, false)
	if strings.Contains(all, "THEN 'number'") {
		t.Fatalf("default scope gained a number branch:\n%s", all)
	}
	if !strings.Contains(all, "ELSE 'comment'") {
		t.Fatalf("default scope lost the comment fallback:\n%s", all)
	}
}

func TestBuildSearchQuery_ProjectFilterPrunesComments(t *testing.T) {
	var projectID pgtype.UUID
	if err := projectID.Scan("11111111-1111-1111-1111-111111111111"); err != nil {
		t.Fatalf("scan project UUID: %v", err)
	}

	cases := []struct {
		name           string
		phrase         string
		terms          []string
		num            int
		hasNum         bool
		includeClosed  bool
		terminalKeys   []string
		wantProjectIdx int
	}{
		{
			name:           "single term open only",
			phrase:         "alpha",
			terms:          []string{"alpha"},
			num:            0,
			hasNum:         false,
			includeClosed:  false,
			terminalKeys:   []string{"done", "cancelled"},
			wantProjectIdx: 6,
		},
		{
			name:           "multi term with number and closed included",
			phrase:         "MUL-42 beta",
			terms:          []string{"MUL-42", "beta"},
			num:            42,
			hasNum:         true,
			includeClosed:  true,
			terminalKeys:   nil,
			wantProjectIdx: 8,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			unfilteredQuery, unfilteredArgs := buildScopedSearchQuery(
				tc.phrase, append([]string(nil), tc.terms...), tc.num, tc.hasNum, tc.includeClosed, tc.terminalKeys, pgtype.UUID{}, false,
			)
			if strings.Contains(unfilteredQuery, "i.project_id =") {
				t.Fatalf("unfiltered query must not filter by project_id:\n%s", unfilteredQuery)
			}
			if tc.includeClosed && strings.Contains(unfilteredQuery, "EXISTS (SELECT 1 FROM issue") {
				t.Fatalf("unfiltered all-status query must not add an issue lookup:\n%s", unfilteredQuery)
			}

			filteredQuery, filteredArgs := buildScopedSearchQuery(
				tc.phrase, append([]string(nil), tc.terms...), tc.num, tc.hasNum, tc.includeClosed, tc.terminalKeys, projectID, false,
			)
			if len(filteredArgs) != len(unfilteredArgs)+1 {
				t.Fatalf("filtered args len = %d, want %d", len(filteredArgs), len(unfilteredArgs)+1)
			}
			// projectID is bound right before the two trailing limit/offset slots.
			if got := filteredArgs[len(filteredArgs)-3]; got != projectID {
				t.Fatalf("projectID arg = %v, want %v", got, projectID)
			}

			commentCTEStart := strings.Index(filteredQuery, "comment_matches AS MATERIALIZED")
			if commentCTEStart < 0 {
				t.Fatalf("filtered query missing comment_matches CTE:\n%s", filteredQuery)
			}
			issueMatchesSection := filteredQuery[:commentCTEStart]
			wantIssueWhere := fmt.Sprintf("WHERE i.workspace_id = $4 AND i.project_id = $%d", tc.wantProjectIdx)
			if !strings.Contains(issueMatchesSection, wantIssueWhere) {
				t.Fatalf("issue_matches CTE missing %q:\n%s", wantIssueWhere, issueMatchesSection)
			}

			wantCommentExists := fmt.Sprintf(
				"AND EXISTS (SELECT 1 FROM issue i WHERE i.id = c.issue_id AND i.workspace_id = $4 AND i.project_id = $%d",
				tc.wantProjectIdx,
			)
			if !tc.includeClosed {
				wantCommentExists += fmt.Sprintf(" AND NOT (i.status = ANY($%d::text[]))", tc.wantProjectIdx-1)
			}
			wantCommentExists += ")"
			if !strings.Contains(filteredQuery[commentCTEStart:], wantCommentExists) {
				t.Fatalf("comment_matches CTE missing %q:\n%s", wantCommentExists, filteredQuery[commentCTEStart:])
			}

			wantLimitOffset := fmt.Sprintf("LIMIT $%d OFFSET $%d", tc.wantProjectIdx+1, tc.wantProjectIdx+2)
			if !strings.Contains(filteredQuery, wantLimitOffset) {
				t.Fatalf("page_candidates CTE missing %q:\n%s", wantLimitOffset, filteredQuery)
			}
		})
	}
}
