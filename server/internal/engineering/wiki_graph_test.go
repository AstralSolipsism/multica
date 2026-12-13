package engineering_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestWikiGraphActiveTopologyAndDegrees(t *testing.T) {
	pages := []db.ProjectBaselinePage{
		{ID: wikiID(1), Slug: "root", Title: "Root"},
		{ID: wikiID(2), Slug: "child", Title: "Child", ParentID: wikiID(1)},
		{ID: wikiID(3), Slug: "other", Title: "Other"},
		{ID: wikiID(4), Slug: "archived", Title: "Archived", ParentID: wikiID(1), ArchivedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true}},
	}
	idx := engineering.NewWikiIndex([]engineering.WikiPageContent{
		{Slug: "root", Title: "Root", Content: "---\ntags: [spec, core]\n---\nRoot excerpt.\n\n[[child]] [[child#Details]] ![[child]] [[root]] [[missing]] [[archived]]"},
		{Slug: "child", Title: "Child", Content: "# Child\nChild excerpt.\n\n## Details\nChild details.\n\n[[root]] [[other]] [[other]]"},
		{Slug: "other", Title: "Other", Content: "Other excerpt."},
	})
	idx.StripBodies()
	graph := engineering.BuildWikiGraph(pages, idx, map[pgtype.UUID]engineering.WikiGraphPageSignals{
		wikiID(1): {HasOpenThreads: true, RelatedIssueCount: 2},
	})

	if len(graph.Nodes) != 3 {
		t.Fatalf("active nodes = %+v", graph.Nodes)
	}
	root, child, other := graph.Nodes[0], graph.Nodes[1], graph.Nodes[2]
	if root.ParentSlug != nil || root.Depth != 0 || child.ParentSlug == nil || *child.ParentSlug != "root" || child.Depth != 1 || other.ParentSlug != nil || other.Depth != 0 {
		t.Fatalf("hierarchy nodes = %+v", graph.Nodes)
	}
	if !reflect.DeepEqual(root.Tags, []string{"spec", "core"}) || child.Tags == nil || len(child.Tags) != 0 {
		t.Fatalf("tags = root %v, child %v", root.Tags, child.Tags)
	}
	if root.Excerpt != "Root excerpt." || child.Excerpt != "Child excerpt." || other.Excerpt != "Other excerpt." {
		t.Fatalf("excerpts = %q, %q, %q", root.Excerpt, child.Excerpt, other.Excerpt)
	}
	if !root.HasOpenThreads || root.RelatedIssueCount != 2 || child.HasOpenThreads || child.RelatedIssueCount != 0 {
		t.Fatalf("signals = %+v", graph.Nodes)
	}
	wantEdges := []engineering.WikiGraphEdge{
		{Source: "root", Target: "child", Kind: "hierarchy"},
		{Source: "root", Target: "child", Kind: "wikilink"},
		{Source: "child", Target: "root", Kind: "wikilink"},
		{Source: "child", Target: "other", Kind: "wikilink"},
	}
	if !reflect.DeepEqual(graph.Edges, wantEdges) {
		t.Fatalf("edges = %+v, want %+v", graph.Edges, wantEdges)
	}
	if root.InboundCount != 1 || root.OutboundCount != 1 || child.InboundCount != 1 || child.OutboundCount != 2 || other.InboundCount != 1 || other.OutboundCount != 0 {
		t.Fatalf("degree counts = %+v", graph.Nodes)
	}
}

func TestWikiGraphEmptyArrays(t *testing.T) {
	graph := engineering.BuildWikiGraph(nil, engineering.NewWikiIndex(nil), nil)
	if graph.Nodes == nil || graph.Edges == nil || len(graph.Nodes) != 0 || len(graph.Edges) != 0 {
		t.Fatalf("empty graph = %#v", graph)
	}
}
