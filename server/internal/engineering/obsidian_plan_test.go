package engineering_test

import (
	"testing"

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
