package handler

import (
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestC4WikiRevisionOnly(t *testing.T) {
	f := newBaselineWikiFixture(t)
	read := func(action, query string) *testutil.Response {
		req := f.request("member", "GET", "/baseline/pages/map/c4"+query, nil, map[string]string{"page": "map"})
		return testutil.Call(t, testHandler.readC4(action), req)
	}
	read("inspect", "").Want(409)
	f.enable()
	const md = "```c4\nspecification {element system}\nmodel {api = system 'Orders'}\n```"
	f.create("admin", "Map", "map", nil, nil, md)
	f.fullWrite("admin", "map", 1, strings.Replace(md, "Orders", "Sales", 1))
	var model c4.C4CanvasModel
	read("inspect", "?revision=1&view=index").Want(200).JSON(&model)
	if !model.Stale || model.Latest != 2 || model.RevisionID == "" || model.Elements[0].Title != "Orders" {
		t.Fatal(model)
	}
	var latest c4.C4CanvasModel
	read("inspect", "").Want(200).JSON(&latest)
	if latest.Stale || latest.Number != 2 || latest.Latest != latest.Number {
		t.Fatal(latest.Revision)
	}
	read("inspect", "?revision=0").Want(400)
	read("inspect", "?view=missing").Want(404)
	var diff c4.C4ModelDiff
	read("diff", "?from=1&to=2").Want(200).JSON(&diff)
	if diff.Elements[0].After.Title != "Sales" {
		t.Fatal(diff)
	}
	export := read("export", "?revision=1").Want(200).Body.String()
	if !strings.Contains(export, model.SHA) || !strings.Contains(export, "Orders") || strings.Contains(export, "Sales") {
		t.Fatal(export)
	}
	req := f.request("task", "POST", "/baseline/c4/validate", map[string]string{"page_slug": "map", "content_markdown": strings.Replace(md, "api = system", "api = missing", 1)}, nil)
	var draft c4.C4CanvasModel
	testutil.Call(t, testHandler.validateC4, req).Want(200).JSON(&draft)
	if draft.Stale || draft.Number != 0 || draft.Diagnostics[0].Line != 3 || f.currentPage("map").CurrentRevisionNumber != 2 {
		t.Fatal(draft)
	}
	f.tryPatch("admin", "map", map[string]any{"base_revision_number": 2, "slug": "new-map"}).Want(200)
	req = f.request("member", "GET", "/baseline/pages/"+model.PageID+"/c4?revision=1", nil, map[string]string{"page": model.PageID})
	var pinned c4.C4CanvasModel
	testutil.Call(t, testHandler.readC4("inspect"), req).Want(200).JSON(&pinned)
	if pinned.PageSlug != "new-map" || pinned.RevisionID != model.RevisionID || pinned.SHA != model.SHA || pinned.Latest != 3 {
		t.Fatal(pinned)
	}
}
