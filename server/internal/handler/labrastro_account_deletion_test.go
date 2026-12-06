package handler

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
)

// The fork's per-user rows have no foreign key to the account, so the
// personal-data step of an account deletion has to reach them itself: a
// deleted account leaves no subscription credential for the poller and no
// tip state or remembered topic behind.
func TestAccountDeletionRemovesQuotaSourcesAndTipState(t *testing.T) {
	ctx := context.Background()
	userID, _ := newDeletionTestUser(t, "")
	other, _ := newDeletionTestUser(t, "")
	ws := dbfx.Workspace(t, "Fork rows", "account-deletion-fork-"+uuid.NewString()[:8])
	dbfx.Insert(t, "quota_source", testutil.Cols{"owner_id": userID, "kind": "glm", "name": "GLM", "credential_ciphertext": []byte{1}})
	tipID := uuid.NewString()
	for _, user := range []string{userID, other} {
		dbfx.InsertNoID(t, "labrastro_issue_tip_state", testutil.Cols{"workspace_id": ws, "tip_id": tipID, "user_id": user, "state": "known"}, "user_id = $1", user)
		dbfx.InsertNoID(t, "labrastro_known_topic", testutil.Cols{"workspace_id": ws, "user_id": user, "topic": "deploy"}, "user_id = $1", user)
	}

	testHandler.RunAccountDeletionCleanup(ctx, commitTestDeletion(t, userID, accountDeletionReport{}).ID)

	for _, row := range [][2]string{{"quota_source", "owner_id"}, {"labrastro_issue_tip_state", "user_id"}, {"labrastro_known_topic", "user_id"}} {
		if n := dbfx.Count(t, "SELECT count(*) FROM "+row[0]+" WHERE "+row[1]+" = $1", userID); n != 0 {
			t.Fatalf("%s rows left = %d", row[0], n)
		}
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM labrastro_known_topic WHERE user_id = $1`, other); n != 1 {
		t.Fatalf("another account's rows = %d, want 1", n)
	}
}
