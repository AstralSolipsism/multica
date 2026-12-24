package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestLabrastroDeleteIssueMilestone(t *testing.T) {
	project := dbfx.Project(t, "Milestone cleanup")
	id := dbfx.Issue(t, "Milestone cleanup", testutil.Cols{"project_id": project})
	dbfx.Exec(t, "INSERT INTO project_engineering_issue_milestone (workspace_id, project_id, issue_id, milestone) VALUES ($1,$2,$3,1)", testWorkspaceID, project, id)
	dbfx.Cleanup(t, "DELETE FROM project_engineering_issue_milestone WHERE issue_id=$1", id)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+id, nil), "id", id)).Want(204)
	if dbfx.Count(t, "SELECT count(*) FROM project_engineering_issue_milestone WHERE issue_id=$1", id) != 0 {
		t.Fatal("issue deletion left a milestone assignment")
	}
}

func TestLabrastroDeleteSkillPlacement(t *testing.T) {
	skill := createRestrictedSkillAs(t, testUserID)
	dbfx.Exec(t, "INSERT INTO labrastro_skill_placement (workspace_id, skill_id, folder_id) VALUES ($1,$2,gen_random_uuid())", testWorkspaceID, skill.ID)
	dbfx.Cleanup(t, "DELETE FROM labrastro_skill_placement WHERE skill_id=$1", skill.ID)
	testutil.Call(t, testHandler.DeleteSkill, withURLParam(newRequest("DELETE", "/api/skills/"+skill.ID, nil), "id", skill.ID)).Want(204)
	if dbfx.Count(t, "SELECT count(*) FROM labrastro_skill_placement WHERE skill_id=$1", skill.ID) != 0 {
		t.Fatal("skill deletion left a folder placement")
	}
}
