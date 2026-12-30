package handler

import (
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
	if !strings.Contains(query, "im.title_phrase") || !strings.Contains(query, "im.description_phrase") {
		t.Fatalf("title_desc scope dropped title/description eligibility:\n%s", query)
	}
	const wantMultiTermEligible = "((im.title_term_0 OR im.description_term_0) AND (im.title_term_1 OR im.description_term_1))"
	if !strings.Contains(query, wantMultiTermEligible) {
		t.Fatalf("title_desc scope missing cross-title/description multi-term eligibility %q:\n%s", wantMultiTermEligible, query)
	}

	// Default scope keeps comments.
	all, _ := buildScopedSearchQuery("foo bar", []string{"foo", "bar"}, 0, false, false, nil, pgtype.UUID{}, false)
	for _, anchor := range []string{"comment_matches AS MATERIALIZED", "COALESCE(cm.comment_phrase, FALSE) THEN 22.0"} {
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
