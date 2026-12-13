package engineering

import (
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type WikiGraphNode struct {
	Slug              string   `json:"slug"`
	Title             string   `json:"title"`
	ParentSlug        *string  `json:"parent_slug"`
	Depth             int      `json:"depth"`
	InboundCount      int      `json:"inbound_count"`
	OutboundCount     int      `json:"outbound_count"`
	Tags              []string `json:"tags"`
	HasOpenThreads    bool     `json:"has_open_threads"`
	RelatedIssueCount int32    `json:"related_issue_count"`
	Excerpt           string   `json:"excerpt"`
}

type WikiGraphEdge struct {
	Source string `json:"source"`
	Target string `json:"target"`
	Kind   string `json:"kind"`
}

type WikiGraph struct {
	Nodes []WikiGraphNode `json:"nodes"`
	Edges []WikiGraphEdge `json:"edges"`
}

type WikiGraphPageSignals struct {
	HasOpenThreads    bool
	RelatedIssueCount int32
}

// BuildWikiGraph keeps the page snapshot's order and counts only unique,
// resolved links between active pages.
func BuildWikiGraph(pages []db.ProjectBaselinePage, idx *WikiIndex, signals map[pgtype.UUID]WikiGraphPageSignals) WikiGraph {
	graph := WikiGraph{
		Nodes: make([]WikiGraphNode, 0, len(pages)),
		Edges: []WikiGraphEdge{},
	}
	activeByID := make(map[pgtype.UUID]int, len(pages))
	for i := range pages {
		if !pages[i].ArchivedAt.Valid {
			activeByID[pages[i].ID] = i
		}
	}
	nodeBySlug := make(map[string]int, len(activeByID))
	for i := range pages {
		p := &pages[i]
		if p.ArchivedAt.Valid {
			continue
		}
		pageIndex := idx.PageIndex(p.Slug)
		tags := []string{}
		if pageIndex >= 0 {
			tags = append(tags, idx.Pages[pageIndex].Tags...)
		}
		signal := signals[p.ID]
		node := WikiGraphNode{
			Slug: p.Slug, Title: p.Title, Tags: tags, Excerpt: idx.ExcerptForSlug(p.Slug),
			HasOpenThreads: signal.HasOpenThreads, RelatedIssueCount: signal.RelatedIssueCount,
		}
		if parentIndex, ok := activeByID[p.ParentID]; ok {
			parentSlug := pages[parentIndex].Slug
			node.ParentSlug = &parentSlug
			graph.Edges = append(graph.Edges, WikiGraphEdge{Source: parentSlug, Target: p.Slug, Kind: "hierarchy"})
			for parentIndex >= 0 {
				node.Depth++
				parentID := pages[parentIndex].ParentID
				parentIndex, ok = activeByID[parentID]
				if !ok {
					break
				}
			}
		}
		nodeBySlug[p.Slug] = len(graph.Nodes)
		graph.Nodes = append(graph.Nodes, node)
	}

	type linkPair struct{ source, target string }
	seen := map[linkPair]bool{}
	for i := range graph.Nodes {
		node := &graph.Nodes[i]
		pageIndex := idx.PageIndex(node.Slug)
		if pageIndex < 0 {
			continue
		}
		for _, link := range idx.LinksFor(pageIndex) {
			if link.Kind != "page" || link.State != "resolved" || link.TargetSlug == "" || link.TargetSlug == node.Slug {
				continue
			}
			target, ok := nodeBySlug[link.TargetSlug]
			if !ok {
				continue
			}
			pair := linkPair{node.Slug, link.TargetSlug}
			if seen[pair] {
				continue
			}
			seen[pair] = true
			graph.Edges = append(graph.Edges, WikiGraphEdge{Source: node.Slug, Target: link.TargetSlug, Kind: "wikilink"})
			node.OutboundCount++
			graph.Nodes[target].InboundCount++
		}
	}
	return graph
}
