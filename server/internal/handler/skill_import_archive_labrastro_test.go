package handler

import (
	"archive/zip"
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

// buildSkillArchiveOfSize returns a valid skill archive of exactly size bytes.
// The padding is a stored entry outside the skill folder, which the importer
// skips, so archives built here differ only in their upload size.
func buildSkillArchiveOfSize(t *testing.T, name string, size int) []byte {
	t.Helper()
	build := func(padding int) []byte {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		skillMd, err := zw.Create(name + "/SKILL.md")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := skillMd.Write([]byte(skillMdWithName(name, "Sized archive"))); err != nil {
			t.Fatal(err)
		}
		pad, err := zw.CreateHeader(&zip.FileHeader{Name: "padding.bin", Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pad.Write(make([]byte, padding)); err != nil {
			t.Fatal(err)
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	archive := build(size - len(build(0)))
	if len(archive) != size {
		t.Fatalf("archive is %d bytes, want %d", len(archive), size)
	}
	return archive
}

// TestImportSkill_ArchiveCapCountsTheArchiveNotTheForm pins
// maxImportArchiveUploadSize to the archive itself, which is what the web
// client checks against MAX_SKILL_ARCHIVE_BYTES, and keeps the body cap as a
// separate guard (OL-143).
func TestImportSkill_ArchiveCapCountsTheArchiveNotTheForm(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("handler test DB not configured")
	}
	const archiveCap = 1 << 20
	lowerSizeCap(t, &maxImportArchiveUploadSize, archiveCap)

	for _, tc := range []struct {
		name    string
		archive int // bytes in the archive
		padding int // bytes in an extra text field
		status  int
		created int
	}{
		{"archive exactly at the cap", archiveCap, 0, http.StatusCreated, 1},
		{"archive one byte over the cap", archiveCap + 1, 0, http.StatusRequestEntityTooLarge, 0},
		// The archive is legal, so only the body cap can reject this form.
		{"archive at the cap in a form past the body cap", archiveCap, multipartOverheadBytes, http.StatusRequestEntityTooLarge, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			name := "archive-cap-" + strings.ReplaceAll(tc.name, " ", "-")
			t.Cleanup(func() {
				_, _ = testPool.Exec(context.Background(), `DELETE FROM skill WHERE workspace_id = $1 AND name = $2`, testWorkspaceID, name)
			})
			req := testutil.WithHeaders(
				newUploadFormRequest(t, "/api/skills/import", name+".skill", buildSkillArchiveOfSize(t, name, tc.archive),
					"on_conflict", "fail", "padding", strings.Repeat("x", tc.padding)),
				"X-Workspace-ID", testWorkspaceID,
			)
			if past := req.ContentLength > archiveCap+multipartOverheadBytes; past != (tc.padding > 0) {
				t.Fatalf("form of %d bytes: past the body cap = %v, want only when padded", req.ContentLength, past)
			}

			testutil.Call(t, testHandler.ImportSkill, req).Want(tc.status)
			created := dbfx.Count(t, `SELECT count(*) FROM skill WHERE workspace_id = $1 AND name = $2`, testWorkspaceID, name)
			if created != tc.created {
				t.Fatalf("skills named %q = %d, want %d", name, created, tc.created)
			}
		})
	}

	t.Run("malformed form", func(t *testing.T) {
		req := testutil.WithHeaders(malformedUploadFormRequest("/api/skills/import"), "X-Workspace-ID", testWorkspaceID)
		testutil.Call(t, testHandler.ImportSkill, req).Want(http.StatusBadRequest)
	})
}
