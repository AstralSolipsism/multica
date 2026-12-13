package engineering

import (
	"reflect"
	"strings"
	"testing"
)

func TestFrontmatterMetadataAndSourceOffsets(t *testing.T) {
	source := "\uFEFF---\r\ntags: [go, \"#中文#\", go]\naliases: [Guide, Guide, 指南]\nowner: Platform\nlabels: [one, two]\nlabrastro_internal: hidden\nnested:\n  key: value\n---\r\nPreamble\n## Heading\nBody\n"
	got := ParseFrontmatter(source)
	if got.EndOffset != strings.Index(source, "Preamble") || !reflect.DeepEqual(got.Tags, []string{"go", "中文"}) || !reflect.DeepEqual(got.Aliases, []string{"Guide", "指南"}) {
		t.Fatalf("frontmatter=%+v", got)
	}
	wantProperties := []FrontmatterProperty{{Key: "owner", Values: []string{"Platform"}}, {Key: "labels", Values: []string{"one", "two"}}}
	if !reflect.DeepEqual(got.Properties, wantProperties) {
		t.Fatalf("properties=%+v", got.Properties)
	}
	merged, err := MergeSection(source, "Heading", "Changed", false)
	if err != nil || !strings.HasPrefix(merged, source[:strings.Index(source, "## Heading")]) {
		t.Fatalf("merge lost source bytes: %q, %v", merged, err)
	}
}

func TestFrontmatterRejectsInvalidOrNonMappingBlocks(t *testing.T) {
	for _, source := range []string{
		" ---\ntags: [go]\n---\nBody",
		"---\ntags: [go\n---\nBody",
		"---\ntags: [one]\ntags: [two]\n---\nBody",
		"---\n- one\n---\nBody",
		"---\ntags: [go]\nBody",
		"---\n" + strings.Repeat(" ", 65536) + "\n---\nBody",
	} {
		if got := ParseFrontmatter(source); got.EndOffset != 0 {
			t.Errorf("accepted invalid frontmatter %q: %+v", source, got)
		}
	}
	if got := ParseFrontmatter("---\n---\nBody"); got.EndOffset != 8 {
		t.Fatalf("empty mapping: %+v", got)
	}
}

func TestFrontmatterAcceptsOnlyStringAndDateAliasesAndTags(t *testing.T) {
	got := ParseFrontmatter("---\ntags: [2026, 2026-12-13, guide]\naliases: [2026, 2026-12-13, Guide]\n---\nBody")
	if !reflect.DeepEqual(got.Tags, []string{"2026-12-13", "guide"}) || !reflect.DeepEqual(got.Aliases, []string{"2026-12-13", "Guide"}) {
		t.Fatalf("frontmatter=%+v", got)
	}
}

func TestFrontmatterIsIndependentDiffAndCommentBlock(t *testing.T) {
	before := "---\nowner: One\n---\nIntro\n## A\nBody"
	after := "---\nowner: Two\n---\nIntro\n## A\nBody"
	diff, err := Compute(before, after, 1)
	if err != nil || len(diff.Modified) != 1 || diff.Modified[0].Anchor != "_frontmatter" || diff.UnchangedCount != 2 {
		t.Fatalf("diff=%+v err=%v", diff, err)
	}
	sections := CommentSections(before)
	if len(sections) != 2 || sections[0].Text != "Intro" || sections[1].Text != "A Body" {
		t.Fatalf("comment sections=%+v", sections)
	}
}
