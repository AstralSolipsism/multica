package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestLabrastroBaselineWikiGraphRejectsQueryParameters(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Graph root", "graph-root", nil, nil, "[[graph-child]]")
	f.create("session", "Graph child", "graph-child", nil, nil, "Child page.")

	var graph engineering.WikiGraph
	testutil.Call(t, testHandler.LabrastroWikiGraph, f.request("task", "GET", "/baseline/graph", nil, nil)).Want(200).JSON(&graph)
	if len(graph.Nodes) != 2 || len(graph.Edges) != 1 {
		t.Fatalf("graph nodes=%d edges=%d", len(graph.Nodes), len(graph.Edges))
	}
	wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroWikiGraph, f.request("task", "GET", "/baseline/graph?limit=1", nil, nil)), 400, "invalid_request")
}
