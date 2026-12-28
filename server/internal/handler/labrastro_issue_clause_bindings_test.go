package handler

import (
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type issueBaselineTestItem struct {
	Origin                string                       `json:"origin"`
	ID                    string                       `json:"id"`
	IssueID               string                       `json:"issue_id"`
	IssueProjectID        string                       `json:"issue_project_id"`
	Historical            bool                         `json:"historical"`
	TargetDisabled        bool                         `json:"target_disabled"`
	PageSlug              string                       `json:"page_slug"`
	SourceIssueID         string                       `json:"source_issue_id"`
	RevisionNumber        int32                        `json:"revision_number"`
	ClauseID              string                       `json:"clause_id"`
	ClauseKey             string                       `json:"clause_key"`
	Title                 string                       `json:"title"`
	SectionAnchor         string                       `json:"section_anchor"`
	TargetProjectID       string                       `json:"target_project_id"`
	RelationKind          string                       `json:"relation_kind"`
	BasisClauseVersionID  string                       `json:"basis_clause_version_id"`
	TargetClauseVersionID string                       `json:"target_clause_version_id"`
	Basis                 *issueBaselineBindingVersion `json:"basis"`
	Target                *issueBaselineBindingVersion `json:"target"`

	BasisSuperseded        *bool `json:"basis_superseded"`
	TargetMatchesEffective bool  `json:"target_matches_effective"`
}

type issueBaselineTestResponse struct {
	Items           []issueBaselineTestItem `json:"items"`
	RestrictedCount int                     `json:"restricted_count"`
}

type issueBaselineTestEnv struct {
	f                 baselineWikiFixture
	clause            string
	basis             string
	target            string
	basisSemanticSame string
}

func newIssueBaselineTestEnv(t *testing.T, private bool) issueBaselineTestEnv {
	t.Helper()
	f := newBaselineWikiFixture(t)
	if private {
		dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", f.project)
		addProjectMemberRow(t, f.project, testUserID)
		addProjectMemberRow(t, f.project, f.memberUser)
	}
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-1] One\nold")
	env := issueBaselineTestEnv{f: f}
	if err := testPool.QueryRow(t.Context(), "SELECT id,effective_version_id FROM project_baseline_clause WHERE project_id=$1", f.project).Scan(&env.clause, &env.basis); err != nil {
		t.Fatal(err)
	}
	f.tryWrite("session", "rules", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-1] One\n**old**", "edit_kind_hint": "editorial"}).Want(http.StatusOK)
	if err := testPool.QueryRow(t.Context(), "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", env.clause).Scan(&env.basisSemanticSame); err != nil {
		t.Fatal(err)
	}
	f.fullWrite("session", "rules", 2, "## [BR-1] One\nnew")
	if err := testPool.QueryRow(t.Context(), "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", env.clause).Scan(&env.target); err != nil {
		t.Fatal(err)
	}
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE workspace_id=$1 AND target_project_id=$2", testWorkspaceID, f.project)
	return env
}

func issueBaselineTestRequest(env issueBaselineTestEnv, actor, method, issueID string, body any) *testutil.Response {
	return testutil.Call(env.f.t, testHandler.LabrastroIssueBaselineBindings, env.f.request(actor, method, "/baseline-bindings", body, map[string]string{"id": issueID}))
}

func issueBaselineTestRead(t *testing.T, env issueBaselineTestEnv, actor, issueID string) (issueBaselineTestResponse, string) {
	t.Helper()
	var out issueBaselineTestResponse
	response := issueBaselineTestRequest(env, actor, http.MethodGet, issueID, nil).Want(http.StatusOK).JSON(&out)
	return out, response.Text()
}

func issueBaselineTestReverse(t *testing.T, env issueBaselineTestEnv, actor, query string) (issueBaselineTestResponse, string) {
	t.Helper()
	var out issueBaselineTestResponse
	response := testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, env.f.request(actor, http.MethodGet, "/baseline/clauses/"+env.clause+"/issues"+query, nil, map[string]string{"clauseId": env.clause})).Want(http.StatusOK).JSON(&out)
	return out, response.Text()
}

func issueBaselineTestBody(env issueBaselineTestEnv, relation, basis, target string) map[string]any {
	body := map[string]any{"project_id": env.f.project, "clause_id": env.clause, "relation_kind": relation}
	if basis != "" {
		body["basis_clause_version_id"] = basis
	}
	if target != "" {
		body["target_clause_version_id"] = target
	}
	return body
}

func TestIssueBaselineBindingValidationUpdateAndRevisionRetention(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Binding validation", testutil.Cols{"project_id": env.f.project})
	post := func(body map[string]any) *testutil.Response {
		return issueBaselineTestRequest(env, "member", http.MethodPost, issue, body)
	}
	post(issueBaselineTestBody(env, "changes", "", env.target)).Want(http.StatusUnprocessableEntity)
	post(issueBaselineTestBody(env, "changes", env.basis, "")).Want(http.StatusUnprocessableEntity)
	post(issueBaselineTestBody(env, "changes", env.basisSemanticSame, env.basis)).Want(http.StatusUnprocessableEntity)
	post(issueBaselineTestBody(env, "invalid", "", env.target)).Want(http.StatusUnprocessableEntity)
	mismatched := newIssueBaselineTestEnv(t, false)
	post(issueBaselineTestBody(env, "changes", mismatched.basis, env.target)).Want(http.StatusUnprocessableEntity)
	var created struct {
		ID string `json:"id"`
	}
	post(issueBaselineTestBody(env, "changes", env.basis, env.target)).Want(http.StatusOK).JSON(&created)
	if created.ID == "" {
		t.Fatal("missing binding id")
	}
	read, _ := issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 1 || read.Items[0].Origin != "clause_binding" || read.Items[0].Basis == nil || read.Items[0].Target == nil || read.Items[0].BasisSuperseded == nil || !*read.Items[0].BasisSuperseded {
		t.Fatalf("bad changes binding: %+v", read.Items)
	}
	if read.Items[0].SectionAnchor != "BR-1" {
		t.Fatalf("binding section anchor = %q, want the clause identity", read.Items[0].SectionAnchor)
	}
	update := issueBaselineTestBody(env, "follows", "", env.target)
	update["id"] = created.ID
	issueBaselineTestRequest(env, "member", http.MethodPut, issue, update).Want(http.StatusOK)
	read, _ = issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 1 || read.Items[0].ID != created.ID || read.Items[0].RelationKind != "follows" || read.Items[0].BasisClauseVersionID != "" {
		t.Fatalf("PUT did not update the logical binding: %+v", read.Items)
	}
	env.f.tryWrite("session", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nsource", "source_issue_id": issue, "change_summary": "Retain revision source"}).Want(http.StatusOK)
	read, _ = issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 2 {
		t.Fatalf("binding replaced revision source: %+v", read.Items)
	}
	var source *issueBaselineTestItem
	for i := range read.Items {
		if read.Items[i].Origin == "revision_source" {
			source = &read.Items[i]
		}
	}
	if source == nil || source.SourceIssueID != issue || source.RevisionNumber != 4 || source.ClauseID != "" {
		t.Fatalf("bad revision_source entry: %+v", source)
	}
	issueBaselineTestRequest(env, "member", http.MethodDelete, issue, nil).Want(http.StatusNotFound)
	req := env.f.request("member", http.MethodDelete, "/baseline-bindings/"+created.ID, nil, map[string]string{"id": issue, "bindingId": created.ID})
	testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req).Want(http.StatusNoContent)
	read, _ = issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 1 || read.Items[0].Origin != "revision_source" {
		t.Fatalf("DELETE removed revision source: %+v", read.Items)
	}
	reverse, _ := issueBaselineTestReverse(t, env, "member", "")
	if len(reverse.Items) != 1 || reverse.Items[0].Origin != "revision_source" || reverse.Items[0].SourceIssueID != issue {
		t.Fatalf("reverse lookup lost revision source: %+v", reverse.Items)
	}
}

func TestIssueBaselineBindingRequiresEngineering(t *testing.T) {
	source, target := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Cross-project binding", testutil.Cols{"project_id": source.f.project})
	var local, cross struct{ ID string }
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(source, "follows", "", source.basis)).Want(200).JSON(&local)
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(target, "follows", "", target.basis)).Want(200).JSON(&cross)
	before, _ := issueBaselineTestRead(t, source, "member", issue)
	for _, f := range []baselineWikiFixture{target.f, source.f} {
		testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
		body := issueBaselineTestBody(target, "verifies", "", target.target)
		wantBaselineWikiCode(t, issueBaselineTestRequest(source, "member", "POST", issue, body), 409, "engineering_disabled")
		body["id"] = local.ID
		wantBaselineWikiCode(t, issueBaselineTestRequest(source, "member", "PUT", issue, body), 409, "engineering_disabled")
		replacement := issueBaselineTestBody(source, "verifies", "", source.target)
		replacement["id"] = cross.ID
		wantBaselineWikiCode(t, issueBaselineTestRequest(source, "member", "PUT", issue, replacement), 409, "engineering_disabled")
		req := source.f.request("member", "DELETE", "/baseline-bindings", nil, map[string]string{"id": issue, "bindingId": cross.ID})
		wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req), 409, "engineering_disabled")
		disabled, _ := issueBaselineTestRead(t, source, "member", issue)
		if !slices.ContainsFunc(disabled.Items, func(b issueBaselineTestItem) bool {
			return b.ID == cross.ID && b.Historical && b.TargetDisabled == (f.project == target.f.project)
		}) {
			t.Fatalf("incorrect read-only state: %+v", disabled.Items)
		}
		f.enable()
		after, _ := issueBaselineTestRead(t, source, "member", issue)
		if !reflect.DeepEqual(after, before) {
			t.Fatalf("failed writes changed the original binding: %+v", after)
		}
	}
}

func TestIssueBaselineBindingTargetMatchesEffectiveAcrossEditorialRevisions(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Review versions", testutil.Cols{"project_id": env.f.project})
	body := issueBaselineTestBody(env, "changes", env.basis, env.target)
	issueBaselineTestRequest(env, "member", http.MethodPost, issue, body).Want(http.StatusOK)
	env.f.tryWrite("session", "rules", map[string]any{
		"base_revision_number": 3, "content_markdown": "## [BR-1] One\n**new**", "edit_kind_hint": "editorial",
	}).Want(http.StatusOK)
	read, _ := issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 1 || !read.Items[0].TargetMatchesEffective || read.Items[0].TargetClauseVersionID != env.target {
		t.Fatalf("editorial revision lost the target's semantic match: %+v", read.Items)
	}
	env.f.fullWrite("session", "rules", 4, "## [BR-1] One\nChanged contract")
	read, _ = issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 1 || read.Items[0].TargetMatchesEffective {
		t.Fatalf("changed contract still matches the target: %+v", read.Items)
	}
}

func TestIssueBaselineBindingWithoutMarkdownSection(t *testing.T) {
	item := issueBaselineBindingResponse(db.ListIssueBaselineClauseBindingsRow{
		ClauseKey: "BR-4", PageSlug: "delivery", TargetRevisionNumber: 2, Historical: true,
	}, "TEST", "done")
	if item.Title != "BR-4" || item.SectionAnchor != "" || item.PageSlug != "delivery" || item.Target.RevisionNumber != 2 {
		t.Fatalf("missing revision fallback: %+v", item)
	}
}

func TestIssueBaselineBindingSectionAnchorsMatchWikiTree(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-1] Explicit\nold\n## Plain title\nplain")
	var explicitClause, implicitClause string
	if err := testPool.QueryRow(t.Context(), "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-1'", f.project).Scan(&explicitClause); err != nil {
		t.Fatal(err)
	}
	if err := testPool.QueryRow(t.Context(), "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND title='Plain title'", f.project).Scan(&implicitClause); err != nil {
		t.Fatal(err)
	}
	issue := dbfx.Issue(t, "Section anchors", testutil.Cols{"project_id": f.project})
	for _, clauseID := range []string{explicitClause, implicitClause} {
		body := map[string]any{"project_id": f.project, "clause_id": clauseID, "relation_kind": "follows"}
		testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, f.request("member", http.MethodPost, "/baseline-bindings", body, map[string]string{"id": issue})).Want(http.StatusOK)
	}
	env := issueBaselineTestEnv{f: f, clause: explicitClause}
	read, _ := issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 2 {
		t.Fatalf("anchor bindings = %+v, want two", read.Items)
	}
	treeAnchors := map[string]string{}
	for _, section := range f.currentPage("rules").Sections {
		treeAnchors[section.Title] = section.Anchor
	}
	for _, item := range read.Items {
		if item.SectionAnchor != treeAnchors[item.Title] {
			t.Errorf("clause %q anchor = %q, Wiki tree = %q", item.ClauseKey, item.SectionAnchor, treeAnchors[item.Title])
		}
	}
	if treeAnchors["Explicit"] != "BR-1" || treeAnchors["Plain title"] != "Plain title" {
		t.Fatalf("unexpected Wiki tree anchors: %+v", treeAnchors)
	}
}

func TestIssueBaselineBindingTargetRevocationAndCompletedReverse(t *testing.T) {
	source := newIssueBaselineTestEnv(t, false)
	target := newIssueBaselineTestEnv(t, true)
	done := dbfx.Issue(t, "Completed public issue", testutil.Cols{"project_id": source.f.project, "status": "done"})
	open := dbfx.Issue(t, "Open public issue", testutil.Cols{"project_id": source.f.project})
	addProjectMemberRow(t, target.f.project, source.f.memberUser)
	for _, issue := range []string{done, open} {
		issueBaselineTestRequest(source, "member", http.MethodPost, issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	}
	reverse, _ := issueBaselineTestReverse(t, target, "session", "")
	if len(reverse.Items) != 2 || reverse.RestrictedCount != 0 {
		t.Fatalf("completed issues are not included by default: %+v", reverse)
	}
	reverse, _ = issueBaselineTestReverse(t, target, "session", "?include_completed=false")
	if len(reverse.Items) != 1 || reverse.Items[0].RelationKind != "verifies" {
		t.Fatalf("completed filter failed: %+v", reverse)
	}
	removeProjectMemberRow(t, target.f.project, source.f.memberUser)
	read, body := issueBaselineTestRead(t, source, "member", done)
	if len(read.Items) != 0 || read.RestrictedCount != 1 {
		t.Fatalf("revoked target was not redacted: %+v", read)
	}
	for _, secret := range []string{target.f.project, target.clause, "BR-1", "Rules"} {
		if strings.Contains(body, secret) {
			t.Fatalf("restricted response leaks %q: %s", secret, body)
		}
	}
	issueBaselineTestRequest(source, "member", http.MethodPost, open, issueBaselineTestBody(target, "follows", "", target.target)).Want(http.StatusNotFound)
	testutil.Call(t, testHandler.baselineClauses, target.f.request("member", http.MethodGet, "/baseline/clauses", nil, nil)).Want(http.StatusOK)
	// The source member's own fixture credentials do not gain access to the target.
	testutil.Call(t, testHandler.baselineClauses, source.f.request("member", http.MethodGet, "/baseline/clauses", nil, map[string]string{"id": target.f.project})).Want(http.StatusNotFound)
	reverse, _ = issueBaselineTestReverse(t, target, "session", "")
	if len(reverse.Items) != 2 {
		t.Fatalf("target-side reader lost visible public issues: %+v", reverse)
	}
}

func TestIssueBaselineBindingIssueRevocationIsRestrictedInReverse(t *testing.T) {
	source := newIssueBaselineTestEnv(t, true)
	target := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Private source issue", testutil.Cols{"project_id": source.f.project})
	issueBaselineTestRequest(source, "member", http.MethodPost, issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	read, _ := issueBaselineTestRead(t, source, "member", issue)
	if len(read.Items) != 1 || read.RestrictedCount != 0 {
		t.Fatalf("private issue member lost binding: %+v", read)
	}
	issueBaselineTestRequest(target, "member", http.MethodGet, issue, nil).Want(http.StatusNotFound)
	reverse, body := issueBaselineTestReverse(t, target, "member", "")
	if len(reverse.Items) != 0 || reverse.RestrictedCount != 1 {
		t.Fatalf("private source issue leaked into reverse lookup: %+v", reverse)
	}
	for _, secret := range []string{issue, source.f.project, "Private source issue"} {
		if strings.Contains(body, secret) {
			t.Fatalf("reverse response leaks %q: %s", secret, body)
		}
	}
	removeProjectMemberRow(t, source.f.project, source.f.memberUser)
	issueBaselineTestRequest(source, "member", http.MethodGet, issue, nil).Want(http.StatusNotFound)
	reverse, _ = issueBaselineTestReverse(t, target, "member", "")
	if reverse.RestrictedCount != 1 || len(reverse.Items) != 0 {
		t.Fatalf("revocation did not remain dynamically restricted: %+v", reverse)
	}
}

func TestIssueBaselineBindingAgentUsesOriginatorAndOwner(t *testing.T) {
	source := newIssueBaselineTestEnv(t, false)
	target := newIssueBaselineTestEnv(t, true)
	issue := dbfx.Issue(t, "Agent binding", testutil.Cols{"project_id": source.f.project})
	addProjectMemberRow(t, target.f.project, source.f.memberUser)
	dbfx.Exec(t, "UPDATE agent_task_queue SET originator_user_id=$1,accountable_user_id=$1 WHERE id=$2", source.f.memberUser, source.f.task)
	issueBaselineTestRequest(source, "task", http.MethodPost, issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	removeProjectMemberRow(t, target.f.project, source.f.memberUser)
	read, body := issueBaselineTestRead(t, source, "task", issue)
	if len(read.Items) != 0 || read.RestrictedCount != 1 || strings.Contains(body, target.clause) {
		t.Fatalf("agent originator revocation was ignored: %+v %s", read, body)
	}
	addProjectMemberRow(t, target.f.project, source.f.memberUser)
	removeProjectMemberRow(t, target.f.project, testUserID)
	read, _ = issueBaselineTestRead(t, source, "task", issue)
	if len(read.Items) != 0 || read.RestrictedCount != 1 {
		t.Fatalf("agent owner revocation was ignored: %+v", read)
	}
}

func TestIssueBaselineBindingTerminalSnapshotsAreImmutable(t *testing.T) {
	archived := createTestCustomStatus(t, "archived_delivery", "closed")
	for _, status := range []string{"done", "cancelled", archived.Key} {
		t.Run(status, func(t *testing.T) {
			env := newIssueBaselineTestEnv(t, false)
			issue := dbfx.Issue(t, "Terminal binding "+status, testutil.Cols{"project_id": env.f.project})
			var created struct {
				ID string `json:"id"`
			}
			issueBaselineTestRequest(env, "member", http.MethodPost, issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(http.StatusOK).JSON(&created)
			testutil.Call(t, testHandler.UpdateIssue, env.f.request("member", http.MethodPut, "/api/issues/"+issue, map[string]any{"status": status}, map[string]string{"id": issue})).Want(http.StatusOK)

			issueBaselineTestRequest(env, "member", http.MethodPost, issue, issueBaselineTestBody(env, "follows", "", env.target)).Want(http.StatusConflict)
			update := issueBaselineTestBody(env, "verifies", "", env.target)
			update["id"] = created.ID
			issueBaselineTestRequest(env, "member", http.MethodPut, issue, update).Want(http.StatusConflict)
			req := env.f.request("member", http.MethodDelete, "/baseline-bindings/"+created.ID, nil, map[string]string{"id": issue, "bindingId": created.ID})
			testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req).Want(http.StatusConflict)

			var id, relation, target string
			if err := testPool.QueryRow(t.Context(), "SELECT id,relation_kind,target_clause_version_id FROM issue_baseline_clause_binding WHERE id=$1", created.ID).Scan(&id, &relation, &target); err != nil {
				t.Fatal(err)
			}
			if id != created.ID || relation != "follows" || target != env.basis {
				t.Fatalf("terminal mutation changed snapshot: id=%s relation=%s target=%s", id, relation, target)
			}
			testutil.Call(t, testHandler.UpdateIssue, env.f.request("member", http.MethodPut, "/api/issues/"+issue, map[string]any{"project_id": nil}, map[string]string{"id": issue})).Want(http.StatusOK)
			read, _ := issueBaselineTestRead(t, env, "member", issue)
			if len(read.Items) != 1 || !read.Items[0].Historical || read.Items[0].ID != created.ID || read.Items[0].TargetClauseVersionID != env.basis {
				t.Fatalf("terminal forward read lost snapshot: %+v", read)
			}
			reverse, _ := issueBaselineTestReverse(t, env, "member", "")
			if len(reverse.Items) != 1 || reverse.Items[0].ID != created.ID {
				t.Fatalf("terminal reverse read lost snapshot: %+v", reverse)
			}
			reverse, _ = issueBaselineTestReverse(t, env, "member", "?include_completed=false")
			if len(reverse.Items) != 0 {
				t.Fatalf("terminal issue survived include_completed=false: %+v", reverse)
			}
		})
	}
}

func TestIssueBaselineBindingConcurrentTerminalBackfillConflict(t *testing.T) {
	for _, reverse := range []bool{false, true} {
		name := "basis then target"
		if reverse {
			name = "target then basis"
		}
		t.Run(name, func(t *testing.T) {
			env := newIssueBaselineTestEnv(t, false)
			issue := dbfx.Issue(t, "Concurrent terminal backfill "+name, testutil.Cols{"project_id": env.f.project, "status": "done"})
			tx, err := testPool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(t.Context())
			if _, err = tx.Exec(t.Context(), "LOCK TABLE issue_baseline_clause_binding IN SHARE MODE"); err != nil {
				t.Fatal(err)
			}
			versions := []string{env.basis, env.target}
			if reverse {
				versions[0], versions[1] = versions[1], versions[0]
			}
			type writeResult struct {
				version  string
				response *testutil.Response
			}
			results := make(chan writeResult, len(versions))
			for _, version := range versions {
				req := env.f.request("member", http.MethodPost, "/baseline-bindings", issueBaselineTestBody(env, "follows", "", version), map[string]string{"id": issue})
				go func() {
					results <- writeResult{version: version, response: testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req)}
				}()
			}
			waitForLockWaiters(t, tx.Conn().PgConn().PID(), 2)
			if err = tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			var winnerID, winnerVersion string
			for range versions {
				result := <-results
				switch result.response.Code {
				case http.StatusOK:
					if winnerID != "" {
						t.Fatalf("both terminal backfills succeeded: %s and %s", winnerVersion, result.version)
					}
					var created struct {
						ID string `json:"id"`
					}
					result.response.JSON(&created)
					winnerID, winnerVersion = created.ID, result.version
				case http.StatusConflict:
				default:
					t.Fatalf("terminal backfill status=%d body=%s", result.response.Code, result.response.Text())
				}
			}
			if winnerID == "" {
				t.Fatal("neither terminal backfill succeeded")
			}
			var storedID, storedVersion string
			if err = testPool.QueryRow(t.Context(), "SELECT id,target_clause_version_id FROM issue_baseline_clause_binding WHERE issue_id=$1", issue).Scan(&storedID, &storedVersion); err != nil {
				t.Fatal(err)
			}
			if storedID != winnerID || storedVersion != winnerVersion {
				t.Fatalf("stored binding id=%s version=%s, successful response id=%s version=%s", storedID, storedVersion, winnerID, winnerVersion)
			}
			read, _ := issueBaselineTestRead(t, env, "member", issue)
			if len(read.Items) != 1 || read.Items[0].ID != winnerID || read.Items[0].TargetClauseVersionID != winnerVersion {
				t.Fatalf("terminal read does not match winner: %+v", read.Items)
			}
		})
	}
}

func TestIssueBaselineBindingWritesWaitForTerminalStatus(t *testing.T) {
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		t.Run(method, func(t *testing.T) {
			env := newIssueBaselineTestEnv(t, false)
			issue := dbfx.Issue(t, "Concurrent terminal binding "+method, testutil.Cols{"project_id": env.f.project})
			var created struct {
				ID string `json:"id"`
			}
			issueBaselineTestRequest(env, "member", http.MethodPost, issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(http.StatusOK).JSON(&created)
			tx, err := testPool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(t.Context())
			if _, err = tx.Exec(t.Context(), "SELECT 1 FROM issue WHERE id=$1 FOR UPDATE", issue); err != nil {
				t.Fatal(err)
			}
			var req = env.f.request("member", method, "/baseline-bindings", issueBaselineTestBody(env, "follows", "", env.target), map[string]string{"id": issue})
			switch method {
			case http.MethodPut:
				body := issueBaselineTestBody(env, "verifies", "", env.target)
				body["id"] = created.ID
				req = env.f.request("member", method, "/baseline-bindings", body, map[string]string{"id": issue})
			case http.MethodDelete:
				req = env.f.request("member", method, "/baseline-bindings/"+created.ID, nil, map[string]string{"id": issue, "bindingId": created.ID})
			}
			type writeResult struct {
				status int
				body   string
			}
			result := make(chan writeResult, 1)
			go func() {
				response := testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req)
				result <- writeResult{status: response.Code, body: response.Text()}
			}()
			waitForLockWaiters(t, tx.Conn().PgConn().PID(), 1)
			if _, err = tx.Exec(t.Context(), "UPDATE issue SET status='done' WHERE id=$1", issue); err != nil {
				t.Fatal(err)
			}
			if err = tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			write := <-result
			if write.status != http.StatusConflict {
				t.Fatalf("concurrent terminal binding status=%d body=%s", write.status, write.body)
			}
			var relation, target string
			if err = testPool.QueryRow(t.Context(), "SELECT relation_kind,target_clause_version_id FROM issue_baseline_clause_binding WHERE id=$1", created.ID).Scan(&relation, &target); err != nil {
				t.Fatal(err)
			}
			if relation != "follows" || target != env.basis {
				t.Fatalf("concurrent terminal write changed snapshot: relation=%s target=%s", relation, target)
			}
		})
	}
}

func TestIssueBaselineBindingDeliveryHistory(t *testing.T) {
	source := newIssueBaselineTestEnv(t, true)
	target := newIssueBaselineTestEnv(t, true)
	f := target.f
	addProjectMemberRow(t, source.f.project, f.memberUser)
	f.create("session", "Delivery", "delivery", nil, nil, "## [BR-4] Rule\nOriginal")
	dbfx.QueryRow(t, "SELECT id,effective_version_id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-4'", f.project).Scan(&target.clause, &target.basis)
	f.fullWrite("session", "delivery", 1, "## [BR-4] Rule\nRevised")
	dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", target.clause).Scan(&target.target)
	bind := func(title, project, relation, basis string) string {
		id := dbfx.Issue(t, title, testutil.Cols{"project_id": project})
		issueBaselineTestRequest(target, "session", "POST", id, issueBaselineTestBody(target, relation, basis, target.target)).Want(200)
		return id
	}
	issue := bind("Delivery A", source.f.project, "changes", target.basis)
	bind("Delivery B", f.project, "changes", target.basis)
	bind("Verification", f.project, "verifies", "")
	active, _ := issueBaselineTestRead(t, target, "member", issue)
	if len(active.Items) != 1 || active.Items[0].Historical {
		t.Fatalf("expected a current binding: %+v", active)
	}
	dbfx.Cleanup(t, "DELETE FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	task := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": testUserID, "accountable_user_id": testUserID})
	claimTaskForRuntimeGuard(t, runtime, daemon)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", task)
	before, _ := readContractContext(f, issue, "member")
	if len(before.Receipts) != 1 || before.Receipts[0].IssueProjectID != source.f.project || len(before.Receipts[0].AssembledClauses) != 1 {
		t.Fatal("expected a delivery receipt for BR-4")
	}
	delivered := before.Receipts[0].AssembledClauses[0]
	update := func(fields map[string]any) *testutil.Response {
		return testutil.Call(t, testHandler.UpdateIssue, f.request("session", "PUT", "/api/issues/"+issue, fields, map[string]string{"id": issue})).Want(200)
	}
	update(map[string]any{"status": "done"})
	f.fullWrite("session", "delivery", 2, "Moved")
	f.create("session", "New rules", "new-rules", nil, nil, "## [BR-4] Renamed\nRevised")
	check := func(step string) {
		t.Helper()
		reverse, _ := issueBaselineTestReverse(t, target, "member", "")
		forward, _ := issueBaselineTestRead(t, target, "member", issue)
		got, _ := readContractContext(f, issue, "member")
		if len(reverse.Items) != 3 || len(forward.Items) != 1 || !reflect.DeepEqual(got.Receipts, before.Receipts) || got.Preview.Text != "" {
			t.Fatalf("%s: reverse=%d forward=%d receipts=%d preview=%q", step, len(reverse.Items), len(forward.Items), len(got.Receipts), got.Preview.Text)
		}
		item := forward.Items[0]
		if !item.Historical || item.ID != active.Items[0].ID || item.PageSlug != delivered.PageSlug ||
			item.IssueProjectID != source.f.project || item.RelationKind != "changes" ||
			item.Title != delivered.Title || item.SectionAnchor != delivered.SectionAnchor ||
			item.BasisClauseVersionID != delivered.BasisClauseVersionID || item.TargetClauseVersionID != delivered.TargetClauseVersionID ||
			!slices.ContainsFunc(reverse.Items, func(r issueBaselineTestItem) bool { return reflect.DeepEqual(item, r) }) {
			t.Fatalf("%s: binding differs from delivery: %+v", step, item)
		}
		t.Logf("%s: BR-4 reverse=%d forward=%d binding=%s basis=v%d target=v%d receipt=%s",
			step, len(reverse.Items), len(forward.Items), item.ID, item.Basis.RevisionNumber, item.Target.RevisionNumber, got.Receipts[0].SnapshotSHA256)
	}
	checkHiddenIssue := func() {
		t.Helper()
		reverse, body := issueBaselineTestReverse(t, target, "member", "")
		if len(reverse.Items) != 2 || reverse.RestrictedCount != 1 || strings.Contains(body, issue) || strings.Contains(body, "Delivery A") {
			t.Fatalf("restricted issue exposed in reverse: %s", body)
		}
		t.Logf("access revoked: reverse=%d restricted=%d", len(reverse.Items), reverse.RestrictedCount)
	}
	checkHiddenContract := func() {
		t.Helper()
		forward, refs := issueBaselineTestRead(t, target, "member", issue)
		got, body := readContractContext(f, issue, "member")
		if len(forward.Items) != 0 || forward.RestrictedCount != 1 || strings.Contains(refs, "BR-4") ||
			len(got.Receipts) != 0 || strings.Contains(body, before.Receipts[0].SnapshotSHA256) {
			t.Fatalf("restricted contract exposed: %s %s", refs, body)
		}
		t.Logf("access revoked: forward=%d restricted=%d receipts=%d", len(forward.Items), forward.RestrictedCount, len(got.Receipts))
	}

	update(map[string]any{"project_id": nil})
	check("detached")
	removeProjectMemberRow(t, source.f.project, f.memberUser)
	checkHiddenIssue()
	checkHiddenContract()
	addProjectMemberRow(t, source.f.project, f.memberUser)
	update(map[string]any{"project_id": source.f.project})
	check("rejoined")
	destination := dbfx.Project(t, "Destination", testutil.Cols{"visibility": "private"})
	addProjectMemberRow(t, destination, testUserID)
	addProjectMemberRow(t, destination, f.memberUser)
	checkReopen := func(step string, project *string) {
		t.Helper()
		var moved IssueResponse
		update(map[string]any{"status": "in_progress", "project_id": project}).JSON(&moved)
		if moved.Status != "in_progress" || !reflect.DeepEqual(moved.ProjectID, project) {
			t.Fatalf("%s: got status=%s project=%s, want in_progress project=%s", step, moved.Status, derefStr(moved.ProjectID), derefStr(project))
		}
		check(step)
		update(map[string]any{"status": "done", "project_id": source.f.project})
	}
	checkReopen("reopened and detached", nil)
	checkReopen("reopened and transferred", &destination)
	update(map[string]any{"project_id": destination})
	check("transferred")
	update(map[string]any{"status": "in_progress"})
	rebind := issueBaselineTestBody(target, "changes", target.basis, target.target)
	wantBaselineWikiCode(t, issueBaselineTestRequest(target, "session", "POST", issue, rebind), 409, "engineering_disabled")
	check("reopened without engineering")
	dest := f
	dest.project = destination
	dbfx.Cleanup(t, "DELETE FROM project_engineering WHERE project_id=$1", destination)
	dest.enable()
	wantBaselineWikiCode(t, issueBaselineTestRequest(target, "session", "POST", issue, rebind), 409, "baseline_binding_historical")
	check("reopened in another project")
	removeProjectMemberRow(t, source.f.project, f.memberUser)
	wantBaselineWikiCode(t, issueBaselineTestRequest(target, "member", "POST", issue, rebind), 409, "baseline_binding_write_conflict")
	checkHiddenContract()
	addProjectMemberRow(t, source.f.project, f.memberUser)
	removeProjectMemberRow(t, destination, f.memberUser)
	issueBaselineTestRequest(target, "member", "GET", issue, nil).Want(404)
	checkHiddenIssue()
	addProjectMemberRow(t, destination, f.memberUser)
	removeProjectMemberRow(t, f.project, f.memberUser)
	checkHiddenContract()
}

func TestIssueBaselineBindingMoveAndSourceProjectCleanup(t *testing.T) {
	source := newIssueBaselineTestEnv(t, false)
	target := newIssueBaselineTestEnv(t, false)
	moved := dbfx.Issue(t, "Moved binding issue", testutil.Cols{"project_id": source.f.project})
	staying := dbfx.Issue(t, "Source binding issue", testutil.Cols{"project_id": source.f.project})
	var movedBinding struct {
		ID string `json:"id"`
	}
	issueBaselineTestRequest(source, "member", http.MethodPost, moved, issueBaselineTestBody(target, "changes", target.basis, target.target)).Want(http.StatusOK).JSON(&movedBinding)
	issueBaselineTestRequest(source, "member", http.MethodPost, staying, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	testutil.Call(t, testHandler.UpdateIssue, source.f.request("member", http.MethodPut, "/api/issues/"+moved, map[string]any{"project_id": target.f.project}, map[string]string{"id": moved})).Want(http.StatusOK)

	var issueProject, relation, basis, targetVersion string
	if err := testPool.QueryRow(t.Context(), "SELECT issue_project_id,relation_kind,basis_clause_version_id,target_clause_version_id FROM issue_baseline_clause_binding WHERE id=$1", movedBinding.ID).Scan(&issueProject, &relation, &basis, &targetVersion); err != nil {
		t.Fatal(err)
	}
	if issueProject != target.f.project || relation != "changes" || basis != target.basis || targetVersion != target.target {
		t.Fatalf("move changed more than ownership: project=%s relation=%s basis=%s target=%s", issueProject, relation, basis, targetVersion)
	}
	if err := testHandler.Queries.LabrastroDeleteProjectEngineering(t.Context(), db.LabrastroDeleteProjectEngineeringParams{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(source.f.project)}); err != nil {
		t.Fatal(err)
	}
	var movedCount, stayingCount int
	if err := testPool.QueryRow(t.Context(), "SELECT count(*) FROM issue_baseline_clause_binding WHERE id=$1", movedBinding.ID).Scan(&movedCount); err != nil {
		t.Fatal(err)
	}
	if err := testPool.QueryRow(t.Context(), "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1", staying).Scan(&stayingCount); err != nil {
		t.Fatal(err)
	}
	if movedCount != 1 || stayingCount != 0 {
		t.Fatalf("source cleanup kept stale row or deleted moved row: moved=%d staying=%d", movedCount, stayingCount)
	}
	reverse, _ := issueBaselineTestReverse(t, target, "member", "")
	if len(reverse.Items) != 1 || reverse.Items[0].ID != movedBinding.ID {
		t.Fatalf("reverse read after source cleanup = %+v", reverse)
	}
}

func TestIssueBaselineBindingMovedRevisionSourceUsesBothProjectPermissions(t *testing.T) {
	target := newIssueBaselineTestEnv(t, true)
	destination := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Moved revision and binding", testutil.Cols{"project_id": target.f.project})
	issueBaselineTestRequest(target, "member", http.MethodPost, issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	target.f.tryWrite("session", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nrevision secret", "source_issue_id": issue, "change_summary": "revision source secret"}).Want(http.StatusOK)
	testutil.Call(t, testHandler.UpdateIssue, target.f.request("member", http.MethodPut, "/api/issues/"+issue, map[string]any{"project_id": destination.f.project}, map[string]string{"id": issue})).Want(http.StatusOK)
	removeProjectMemberRow(t, target.f.project, target.f.memberUser)

	read, body := issueBaselineTestRead(t, target, "member", issue)
	if len(read.Items) != 0 || read.RestrictedCount != 2 {
		t.Fatalf("single-side revocation leaked moved issue references: %+v", read)
	}
	for _, secret := range []string{"BR-1", "revision source secret", "revision secret"} {
		if strings.Contains(body, secret) {
			t.Fatalf("restricted moved response leaks %q: %s", secret, body)
		}
	}
}

func TestIssueBaselineBindingRevokedUpdateAndDeleteDoNotMutate(t *testing.T) {
	target := newIssueBaselineTestEnv(t, true)
	destination := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Revoked binding writes", testutil.Cols{"project_id": target.f.project})
	var created struct {
		ID string `json:"id"`
	}
	issueBaselineTestRequest(target, "member", http.MethodPost, issue, issueBaselineTestBody(target, "follows", "", target.basis)).Want(http.StatusOK).JSON(&created)
	target.f.tryWrite("session", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nsource", "source_issue_id": issue, "change_summary": "Keep source"}).Want(http.StatusOK)
	testutil.Call(t, testHandler.UpdateIssue, target.f.request("member", http.MethodPut, "/api/issues/"+issue, map[string]any{"project_id": destination.f.project}, map[string]string{"id": issue})).Want(http.StatusOK)
	removeProjectMemberRow(t, target.f.project, target.f.memberUser)

	update := issueBaselineTestBody(target, "verifies", "", target.target)
	update["id"] = created.ID
	issueBaselineTestRequest(target, "member", http.MethodPut, issue, update).Want(http.StatusNotFound)
	req := target.f.request("member", http.MethodDelete, "/baseline-bindings/"+created.ID, nil, map[string]string{"id": issue, "bindingId": created.ID})
	testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req).Want(http.StatusNotFound)
	var relation, version string
	if err := testPool.QueryRow(t.Context(), "SELECT relation_kind,target_clause_version_id FROM issue_baseline_clause_binding WHERE id=$1", created.ID).Scan(&relation, &version); err != nil {
		t.Fatal(err)
	}
	if relation != "follows" || version != target.basis {
		t.Fatalf("revoked writes changed binding: relation=%s target=%s", relation, version)
	}
	read, _ := issueBaselineTestRead(t, target, "member", issue)
	if len(read.Items) != 0 || read.RestrictedCount != 2 {
		t.Fatalf("revoked binding and source were not both restricted: %+v", read)
	}
	reverse, _ := issueBaselineTestReverse(t, target, "session", "")
	if len(reverse.Items) != 2 {
		t.Fatalf("authorized reverse read lost binding or revision source: %+v", reverse)
	}
}

func TestIssueBaselineBindingRetiredClauseRemainsReadable(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Retired clause binding", testutil.Cols{"project_id": env.f.project})
	issueBaselineTestRequest(env, "member", http.MethodPost, issue, issueBaselineTestBody(env, "verifies", "", env.target)).Want(http.StatusOK)
	env.f.fullWrite("session", "rules", 3, "## [BR-2] Replacement\nnew")
	read, _ := issueBaselineTestRead(t, env, "member", issue)
	if len(read.Items) != 1 || read.Items[0].ClauseKey != "BR-1" {
		t.Fatalf("retired clause forward read = %+v", read)
	}
	reverse, _ := issueBaselineTestReverse(t, env, "member", "")
	if len(reverse.Items) != 1 || reverse.Items[0].ClauseKey != "BR-1" {
		t.Fatalf("retired clause reverse read = %+v", reverse)
	}
	other := dbfx.Issue(t, "New retired binding", testutil.Cols{"project_id": env.f.project})
	issueBaselineTestRequest(env, "member", http.MethodPost, other, issueBaselineTestBody(env, "follows", "", env.target)).Want(http.StatusNotFound)
}

func TestIssueBaselineBindingProjectDeleteFirstLeavesNoOrphan(t *testing.T) {
	source := newIssueBaselineTestEnv(t, false)
	target := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Delete first binding race", testutil.Cols{"project_id": source.f.project})
	tx, err := testPool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	q := db.New(tx)
	if _, err = q.LockProjectForDelete(t.Context(), db.LockProjectForDeleteParams{ID: parseUUID(target.f.project), WorkspaceID: parseUUID(testWorkspaceID)}); err != nil {
		t.Fatal(err)
	}
	type writeResult struct {
		status int
		body   string
	}
	result := make(chan writeResult, 1)
	req := source.f.request("member", http.MethodPost, "/baseline-bindings", issueBaselineTestBody(target, "verifies", "", target.target), map[string]string{"id": issue})
	go func() {
		response := testutil.Call(t, testHandler.LabrastroIssueBaselineBindings, req)
		result <- writeResult{status: response.Code, body: response.Text()}
	}()
	waitForLockWaiters(t, tx.Conn().PgConn().PID(), 1)
	if err = q.LabrastroDeleteProjectEngineering(t.Context(), db.LabrastroDeleteProjectEngineeringParams{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(target.f.project)}); err != nil {
		t.Fatal(err)
	}
	if err = q.DetachProjectReferences(t.Context(), db.DetachProjectReferencesParams{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(target.f.project)}); err != nil {
		t.Fatal(err)
	}
	if err = q.DeleteProject(t.Context(), db.DeleteProjectParams{WorkspaceID: parseUUID(testWorkspaceID), ID: parseUUID(target.f.project)}); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	write := <-result
	if write.status != http.StatusNotFound {
		t.Fatalf("binding after target deletion status=%d body=%s", write.status, write.body)
	}
	var count int
	if err = testPool.QueryRow(t.Context(), "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1", issue).Scan(&count); err != nil || count != 0 {
		t.Fatalf("delete-first race left orphan rows=%d err=%v", count, err)
	}
}

func TestIssueBaselineBindingProjectAndIssueCleanup(t *testing.T) {
	source := newIssueBaselineTestEnv(t, false)
	target := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Binding cleanup", testutil.Cols{"project_id": source.f.project})
	issueBaselineTestRequest(source, "member", http.MethodPost, issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	if err := testHandler.Queries.DeleteIssueDependents(t.Context(), db.DeleteIssueDependentsParams{ID: parseUUID(issue), WorkspaceID: parseUUID(testWorkspaceID)}); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := testPool.QueryRow(t.Context(), "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1", issue).Scan(&count); err != nil || count != 0 {
		t.Fatalf("issue dependents retained binding: count=%d err=%v", count, err)
	}
	issueBaselineTestRequest(source, "member", http.MethodPost, issue, issueBaselineTestBody(target, "verifies", "", target.target)).Want(http.StatusOK)
	if err := testHandler.Queries.LabrastroDeleteProjectEngineering(t.Context(), db.LabrastroDeleteProjectEngineeringParams{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(target.f.project)}); err != nil {
		t.Fatal(err)
	}
	if err := testPool.QueryRow(t.Context(), "SELECT count(*) FROM issue_baseline_clause_binding WHERE issue_id=$1", issue).Scan(&count); err != nil || count != 0 {
		t.Fatalf("target project cleanup retained binding: count=%d err=%v", count, err)
	}
}
