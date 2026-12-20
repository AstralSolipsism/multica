package engineering_test

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"

	"github.com/multica-ai/multica/server/internal/engineering"
)

func TestVaultMoveDoesNotReviseCompactedSiblings(t *testing.T) {
	pages := engineering.WikiTree{
		{ID: wikiID(1), Slug: "first", Title: "First", LastRevisionNumber: 2},
		{ID: wikiID(2), Slug: "second", Title: "Second", Position: 1, LastRevisionNumber: 4},
		{ID: wikiID(3), Slug: "absent", Title: "Absent", Position: 2},
	}
	notes := []engineering.VaultNote{
		{Path: "Second.md", Title: "Second", Slug: "second"},
		{Path: "Second/First.md", ParentPath: "Second.md", Title: "First", Slug: "first"},
	}
	var out engineering.VaultImportResult
	plan, err := engineering.NewVaultSnapshot(pages, nil).PlanImport(notes, nil, nil, &out)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Pages[1].Position != 0 || plan.Pages[2].Position != 1 || plan.Edits[0].Kind != "" || out.Changes[0].Action != "unchanged" || out.Changes[0].Next != 0 {
		t.Fatalf("compaction created history: %+v %+v", plan.Pages, out)
	}
	if plan.Pages[0].ParentID != pages[1].ID || plan.Edits[1].Kind != "move" || out.Changes[1].Next != 3 || out.Summary.Update != 1 || out.Summary.Unchanged != 1 {
		t.Fatalf("real move: %+v", out)
	}
}

func TestVaultFinalMarkdownBytes(t *testing.T) {
	// Keep the project at its limit with one shared string for the untouched pages.
	const limit = engineering.MaxWikiProjectContentBytes
	body := strings.Repeat("a", engineering.MaxWikiContentBytes)
	v := engineering.VaultSnapshot{Revisions: map[pgtype.UUID]db.ProjectBaselineRevision{}}
	for i := 1; i <= limit/len(body); i++ {
		id := wikiID(byte(i))
		v.Pages = append(v.Pages, db.ProjectBaselinePage{ID: id, Slug: "p-" + id.String(), CurrentRevisionID: id, Position: int32(i - 1)})
		v.Revisions[id] = db.ProjectBaselineRevision{ContentMarkdown: body}
	}
	notes := []engineering.VaultNote{
		{Path: "A.md", Slug: v.Pages[0].Slug, Title: "A", Content: body[:len(body)-3]},
		{Path: "B.md", Title: "B", Content: "中"},
	}
	var out engineering.VaultImportResult
	if _, err := v.PlanImport(notes, nil, nil, &out); err != nil || out.Summary.TotalBytes != limit {
		t.Fatalf("exact limit: %+v, %v", out.Summary, err)
	}
	notes[1].Content += "!"
	out = engineering.VaultImportResult{}
	_, err := v.PlanImport(notes, nil, nil, &out)
	if issue, ok := errors.AsType[*engineering.VaultIssue](err); !ok || issue.Code != "baseline_too_large" || out.Summary.TotalBytes != limit+1 {
		t.Fatalf("one byte over: %+v, %v", out.Summary, err)
	}
	notes[1].Content = body[:len(body)-5] + "[[A]]"
	out = engineering.VaultImportResult{}
	_, err = v.PlanImport(notes, nil, nil, &out)
	if issue, ok := errors.AsType[*engineering.VaultIssue](err); !ok || issue.Code != "baseline_import_invalid_content" || out.Summary.TotalBytes != 0 {
		t.Fatalf("failed rewrite after shortening: %+v, %v", out.Summary, err)
	}
}

func TestVaultTableRoundTrip(t *testing.T) {
	const body = "| Page | Section |\n| --- | --- |\n| [[guide]] | ![[guide#Part\\|指南]] |\n\n[[guide|Prose]]"
	v := engineering.VaultSnapshot{
		Pages: engineering.WikiTree{
			{ID: wikiID(1), Slug: "home", Title: "Home", CurrentRevisionID: wikiID(1)},
			{ID: wikiID(2), Slug: "guide", Title: "Guide", Position: 1, CurrentRevisionID: wikiID(2)},
		},
		Revisions: map[pgtype.UUID]db.ProjectBaselineRevision{
			wikiID(1): {ContentMarkdown: body}, wikiID(2): {ContentMarkdown: "## Part"},
		},
	}
	file, err := os.CreateTemp(t.TempDir(), "vault")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := v.WriteZIP(file, nil); err != nil {
		t.Fatal(err)
	}
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	files, err := engineering.ReadVaultZIP(file, info.Size())
	if err != nil {
		t.Fatal(err)
	}
	notes, assets, err := engineering.ParseVault(files)
	if err != nil {
		t.Fatal(err)
	}
	var out engineering.VaultImportResult
	plan, err := v.PlanImport(notes, assets, nil, &out)
	if err != nil {
		t.Fatal(err)
	}
	for i, note := range notes {
		if note.Slug == "home" {
			if !strings.Contains(note.Content, "[[Guide\\|guide]] | ![[Guide#Part\\|指南]]") || !strings.Contains(note.Content, "[[Guide|Prose]]") || plan.Edits[i].Content != body {
				t.Fatalf("exported %q, imported %q", note.Content, plan.Edits[i].Content)
			}
			return
		}
	}
	t.Fatal("missing Home")
}
