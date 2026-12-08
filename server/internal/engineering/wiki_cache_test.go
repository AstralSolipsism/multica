package engineering

import (
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func testUUID() pgtype.UUID {
	return pgtype.UUID{Bytes: uuid.New(), Valid: true}
}

func TestWikiIndexCacheZeroStaleReadsAndLRU(t *testing.T) {
	ws := testUUID()
	project := testUUID()
	pageID := testUUID()
	rev1, rev2 := testUUID(), testUUID()

	pages := []db.ProjectBaselinePage{{ID: pageID, Slug: "overview", Title: "Overview", CurrentRevisionID: rev1}}
	key1 := ComputeWikiIndexKey(ws, project, pages)
	idx1 := NewWikiIndex([]WikiPageContent{{Slug: "overview", Title: "Overview", Content: "## Rules\nSee [[overview]]."}})
	idx1.StripBodies()

	cache := NewWikiIndexCache(64)
	cache.Put(key1, idx1)
	if got, ok := cache.Get(key1); !ok || got != idx1 || len(got.SectionsForSlug("overview")) != 1 {
		t.Fatalf("expected cache hit with sections, ok=%v", ok)
	}

	// Content edit, rename, and archive each change the content-addressed digest immediately.
	edited := []db.ProjectBaselinePage{{ID: pageID, Slug: "overview", Title: "Overview", CurrentRevisionID: rev2}}
	if _, ok := cache.Get(ComputeWikiIndexKey(ws, project, edited)); ok {
		t.Fatal("stale hit after revision change")
	}
	renamed := []db.ProjectBaselinePage{{ID: pageID, Slug: "overview-v2", Title: "Overview 2", CurrentRevisionID: rev1}}
	if _, ok := cache.Get(ComputeWikiIndexKey(ws, project, renamed)); ok {
		t.Fatal("stale hit after rename")
	}
	archived := []db.ProjectBaselinePage{{ID: pageID, Slug: "overview", Title: "Overview", CurrentRevisionID: rev1, ArchivedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true}}}
	if _, ok := cache.Get(ComputeWikiIndexKey(ws, project, archived)); ok {
		t.Fatal("stale hit after archive")
	}

	// Replacing the same project updates its slot in place; inserting 64 more projects evicts the LRU entry.
	key2 := ComputeWikiIndexKey(ws, project, edited)
	cache.Put(key2, NewWikiIndex([]WikiPageContent{{Slug: "overview", Title: "Overview", Content: "## New"}}))
	if cache.Len() != 1 {
		t.Fatalf("same project should keep 1 slot, got %d", cache.Len())
	}
	for i := 0; i < 64; i++ {
		p := testUUID()
		k := ComputeWikiIndexKey(ws, p, []db.ProjectBaselinePage{{ID: testUUID(), Slug: "p" + strconv.Itoa(i), Title: "P", CurrentRevisionID: testUUID()}})
		cache.Put(k, NewWikiIndex(nil))
	}
	if cache.Len() != 64 {
		t.Fatalf("expected bounded cap 64, got %d", cache.Len())
	}
	if _, ok := cache.Get(key2); ok {
		t.Fatal("expected oldest project to be evicted past capacity 64")
	}
}

func TestExtractIssueNumbers(t *testing.T) {
	md := "见OL-9和OL-10。\n\n跳过 `OL-11`、[[OL-12]]、[OL-13](https://example.com)、OL-14.ts、foo/OL-15、foo_OL-16、ol-17、OL-0 与重复 OL-9。\n\n```go\n// OL-18\n```\n\n结尾 OL-19."
	got := ExtractIssueNumbers(md, "OL", 100)
	want := []int32{9, 10, 19}
	if !slices.Equal(got, want) {
		t.Fatalf("ExtractIssueNumbers=%v want %v", got, want)
	}
	if capped := ExtractIssueNumbers("OL-1 OL-2 OL-3", "OL", 2); !slices.Equal(capped, []int32{1, 2}) {
		t.Fatalf("capped=%v want [1 2]", capped)
	}
	if softBreak := ExtractIssueNumbers("Tickets\nOL-1\nOL-2", "OL", 10); !slices.Equal(softBreak, []int32{1, 2}) {
		t.Fatalf("soft line break=%v want [1 2]", softBreak)
	}
	if hardBreak := ExtractIssueNumbers("Tickets  \nOL-3\\\nOL-4", "OL", 10); !slices.Equal(hardBreak, []int32{3, 4}) {
		t.Fatalf("hard line break=%v want [3 4]", hardBreak)
	}
}
