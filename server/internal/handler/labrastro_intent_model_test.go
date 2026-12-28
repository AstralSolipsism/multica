package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestIntentModelRevisionAndProposal(t *testing.T) {
	a := newWikiAgentFixture(t)
	read := func(query string) *testutil.Response {
		req := a.request("member", "GET", "/baseline/intent-model?page=rules&section=BR-4&"+query, nil, nil)
		return testutil.Call(t, testHandler.readIntentModel, req)
	}
	var original, proposed intentModelView
	read("revision=1").Want(200).JSON(&original)
	if original.Origin.Version == "" || original.Origin.Semantic == "" || original.SpecSHA != "" || len(original.Diagnostics) > 0 {
		t.Fatal(original)
	}
	a.start()
	var p struct{ ID string }
	a.call("agent", "POST", "/proposals", map[string]any{"edit_kind": "contract_change", "page_slug": "rules", "section": "BR-4", "base_revision_number": 1, "reason": "Check model", "content_markdown": "```vdmsl\nmodule Activation\n```"}).Want(201).JSON(&p)
	read("revision=1&proposal_id=" + p.ID).Want(200).JSON(&proposed)
	if proposed.Origin.Version != original.Origin.Version || proposed.Origin.Proposal != p.ID || proposed.Origin.Candidate == "" || proposed.SpecSHA == "" || len(proposed.Diagnostics) != 1 || proposed.Diagnostics[0].Code != "missing_intent-events" {
		t.Fatal(proposed)
	}
	a.fullWrite("admin", "rules", 1, "## [BR-4] Delivery\nOriginal\n### [BR-5] Child\n```vdmsl\nchild\n```")
	read("revision=2&proposal_id=" + p.ID).Want(409)
	var next intentModelView
	read("revision=2").Want(200).JSON(&next)
	if next.Origin.Version != original.Origin.Version || next.Origin.Revision == original.Origin.Revision || next.SpecSHA != "" || len(next.Diagnostics) != 0 {
		t.Fatal(next)
	}
	read("revision=1&proposal_id=" + a.agent).Want(404)
	read("revision=0").Want(400)
}
