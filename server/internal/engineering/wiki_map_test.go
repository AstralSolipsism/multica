package engineering

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestWikiMapOutlineAndIncrementalSamples(t *testing.T) {
	body := "# Title\nIntro.\n## Rule\n> Use exact links.\n### Detail\n#### [K] Leaf\n| A | B |\n| --- | --- |\n| x | y |\n**死守底线**：Keep\n```c4\nx\n```\n## [K] Legacy\nStable."
	old, _ := Index(body)
	outline := SectionOutline(body)
	if len(outline) != 5 || outline[3].Level != 4 || outline[4].Anchor != old[3].Anchor || outline[3].Anchor == outline[4].Anchor {
		t.Fatalf("outline broke stable H1–H3 anchors: %+v / %+v", outline, old)
	}
	if outline[1].Summary != "Use exact links." || outline[3].Tables != 1 || outline[3].C4 != 1 || outline[3].Gates != 1 || !strings.Contains(outline[3].Summary, "表头") {
		t.Fatalf("skeleton=%+v", outline)
	}
	samples := SummarySamples(body)
	changed := SummarySamples(strings.Replace(body, "Stable.", "Changed.", 1))
	if _, ok := changed[outline[1].SHA]; !ok || len(samples) != len(changed) {
		t.Fatal("unmodified section lost its hash")
	}
	big := "## Big\n" + strings.Repeat("中", 5000) + "END"
	for _, sample := range SummarySamples(big) {
		if utf8.RuneCountInString(sample) > 2000 || !strings.HasSuffix(sample, "END") {
			t.Fatalf("sample not bounded head/tail: %d", utf8.RuneCountInString(sample))
		}
	}
}

func TestWikiMapAndImpactAfterStripBodies(t *testing.T) {
	pages := []WikiPageContent{
		{Slug: "a", Title: "A", Content: "## Rule\nSee [[c]]."},
		{Slug: "b", Title: "B", Content: "## Caller\n[[a#Rule]]"},
		{Slug: "c", Title: "C", Content: "## Downstream\n[[b#Caller]]"},
		{Slug: "d", Title: "D", Content: "## Not an edge\nRule and `[[a#Rule]]`"},
	}
	idx := NewWikiIndex(pages)
	idx.StripBodies()
	m := idx.Map("a")
	if m.Bytes != len(pages[0].Content) || m.Inbound != 1 || m.Outbound != 1 || m.Sections[0].Inbound != 1 {
		t.Fatalf("map=%+v", m)
	}
	impact := idx.Impact("a", "Rule", 2)
	if len(impact) != 2 || impact[0].Slug != "b" || impact[0].Section != "Caller" || impact[1].Slug != "c" || impact[1].Via != "b" || impact[1].Depth != 2 {
		t.Fatalf("impact=%+v", impact)
	}
	if got := idx.Impact("a", "Rule", 1); len(got) != 1 {
		t.Fatalf("depth=1: %+v", got)
	}
	slice, err := idx.ReadPageSections("b", pages[1].Content, []string{"Caller", "Caller"})
	if err != nil || len(slice.Sections) != 1 || len(slice.ReferencedSections) != 1 || slice.ReferencedSections[0].Page != "a" {
		t.Fatalf("slice=%+v err=%v", slice, err)
	}
}

func TestWikiImpactCycleAndConvergingPaths(t *testing.T) {
	idx := NewWikiIndex([]WikiPageContent{
		{Slug: "a", Content: "## Target\n[[b#Caller]]"},
		{Slug: "b", Content: "## Caller\n[[a#Target]] [[a#Target]]"},
		{Slug: "c", Content: "## Other\n[[a#Target]]"},
		{Slug: "d", Content: "## Shared\n[[b#Caller]] [[c#Other]]"},
	})
	got := idx.Impact("a", "Target", 2)
	if len(got) != 3 || got[0].Slug != "b" || got[0].Depth != 1 || got[1].Slug != "c" || got[1].Depth != 1 || got[2].Slug != "d" || got[2].Section != "Shared" || got[2].Depth != 2 {
		t.Fatalf("cycle must not return target; duplicate and converging edges must emit one node: %+v", got)
	}
}
