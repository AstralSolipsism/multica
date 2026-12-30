package main

import (
	"context"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Resolve once per recipient batch: incremental clients render inbox:new
// without reloading the list's current issue projections.
func inboxIssuePriority(ctx context.Context, queries *db.Queries, issueID string) *string {
	issue, err := queries.GetIssue(ctx, parseUUID(issueID))
	if err != nil {
		return nil
	}
	return &issue.Priority
}
