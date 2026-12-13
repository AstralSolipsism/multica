package engineering

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"io/fs"
	"strings"
	"testing"
)

func TestReadVaultZIPRejectsUnsafeOrOversizedEntries(t *testing.T) {
	for _, tc := range []struct {
		name, path string
		mode       fs.FileMode
		content    string
		code       string
	}{
		{"parent path", "../Note.md", 0o644, "# Note", "baseline_import_unsafe_path"},
		{"absolute path", "/Note.md", 0o644, "# Note", "baseline_import_unsafe_path"},
		{"symlink", "Note.md", fs.ModeSymlink | 0o777, "Other.md", "baseline_import_unsafe_path"},
		{"expanded size", "Note.md", 0o644, strings.Repeat("x", MaxVaultNoteBytes+1), "baseline_import_too_large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var archive bytes.Buffer
			writer := zip.NewWriter(&archive)
			header := &zip.FileHeader{Name: tc.path, Method: zip.Deflate}
			header.SetMode(tc.mode)
			entry, err := writer.CreateHeader(header)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := io.WriteString(entry, tc.content); err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			files, err := ReadVaultZIP(bytes.NewReader(archive.Bytes()), int64(archive.Len()))
			var problem *VaultProblem
			if !errors.As(err, &problem) || problem.Code != tc.code || problem.Path != tc.path || files != nil {
				t.Fatalf("ReadVaultZIP returned %v, want %s for %q", err, tc.code, tc.path)
			}
		})
	}
}
