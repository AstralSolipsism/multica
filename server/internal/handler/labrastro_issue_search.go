package handler

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
)

func buildSearchQuery(phrase string, terms []string, queryNum int, hasNum bool, includeClosed bool, terminalStatusKeys []string, projectID pgtype.UUID, hiddenProjectIDs ...pgtype.UUID) (string, []any) {
	return buildScopedSearchQuery(phrase, terms, queryNum, hasNum, includeClosed, terminalStatusKeys, projectID, false, hiddenProjectIDs...)
}

func parseIssueSearchScope(w http.ResponseWriter, r *http.Request) (titleDescOnly, ok bool) {
	// scope=title_desc drops comment matching entirely (OL-458): long comment
	// threads carry process noise that buries title/description hits. An absent
	// or empty value keeps the default all-field scope; anything outside the
	// all|title_desc whitelist is rejected so a typo cannot silently widen the
	// result set.
	scope := r.URL.Query().Get("scope")
	switch scope {
	case "", searchScopeAll, searchScopeTitleDesc:
	default:
		writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid scope %q: valid values are all, title_desc", scope))
		return false, false
	}
	return scope == searchScopeTitleDesc, true
}

func issueSearchCommentProjection(titleDescOnly bool) (selectColumns, join string) {
	commentJoin := ""
	if !titleDescOnly {
		commentJoin = "\n		LEFT JOIN comment_matches cm ON cm.issue_id = im.issue_id"
	}
	rankedSelect := "im.issue_id, im.activity_at, cm.snippet_comment_id"
	if titleDescOnly {
		rankedSelect = "im.issue_id, im.activity_at, NULL::uuid AS snippet_comment_id"
	}
	return rankedSelect, commentJoin
}

func issueSearchTermEligibility(index int, titleDescOnly bool) string {
	if titleDescOnly {
		return fmt.Sprintf("(im.title_term_%[1]d OR im.description_term_%[1]d)", index)
	}
	return fmt.Sprintf("(im.title_term_%[1]d OR im.description_term_%[1]d OR COALESCE(cm.comment_term_%[1]d, FALSE))", index)
}

func issueSearchMatchSourceFallback(titleDescOnly bool) string {
	matchSourceElse := "'comment'"
	if titleDescOnly {
		// Reached only when title/description term flags all failed but
		// eligibility still held, i.e. the phrase spread across title and
		// description without either field containing the whole phrase.
		matchSourceElse = "'description'"
	}
	return matchSourceElse
}

func joinIssueSearchCTEs(issueMatchesCTE, commentMatchesCTE, rankedCandidatesCTE, pageCandidatesCTE string) string {
	ctes := []string{issueMatchesCTE}
	if commentMatchesCTE != "" {
		ctes = append(ctes, commentMatchesCTE)
	}
	ctes = append(ctes, rankedCandidatesCTE, pageCandidatesCTE)

	return strings.Join(ctes, ",\n\t")
}

func trimIssueSearchPage(results []searchResult, limit int) ([]searchResult, bool) {
	// Drop the over-fetched row used only to decide has_more.
	hasMore := len(results) > limit
	if hasMore {
		results = results[:limit]
	}
	return results, hasMore
}
