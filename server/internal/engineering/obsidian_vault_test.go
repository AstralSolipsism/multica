package engineering

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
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
		{"Windows drive", `C:\Note.md`, 0o644, "", "baseline_import_unsafe_path"},
		{"hidden traversal", ".vault/../Note.md", 0o644, "", "baseline_import_unsafe_path"},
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
			var problem *VaultIssue
			if !errors.As(err, &problem) || problem.Code != tc.code || problem.Path != tc.path || files != nil {
				t.Fatalf("ReadVaultZIP returned %v, want %s for %q", err, tc.code, tc.path)
			}
		})
	}
}

func TestVaultNoteAtSizeLimit(t *testing.T) {
	files, _ := makeVaultFiles(t, map[string]string{"Note.md": strings.Repeat("x", MaxVaultNoteBytes)})
	if files["Note.md"] == nil {
		t.Fatal("note at size limit was dropped")
	}
}

func TestVaultProperties(t *testing.T) {
	for _, aliases := range []string{"", "aliases: Core\n", "aliases: [Core, Platform]\n"} {
		got, err := EncodeVaultNote("---\n"+aliases+"tags: [one]\nlabrastro_title: old\nlabrastro_slug: stale\n---\nBody", "platform")
		if err != nil || got != "---\n"+aliases+"tags: [one]\nlabrastro_slug: platform\n---\nBody" {
			t.Fatalf("exported properties = %q, %v", got, err)
		}
	}
}

func vaultTestFiles(t *testing.T) (VaultFiles, []byte) {
	t.Helper()
	return makeVaultFiles(t, map[string]string{"Page.md": "![[assets/x.png]]", "assets/x.png": "![[assets/x.png]]"})
}

func makeVaultFiles(t *testing.T, entries map[string]string) (VaultFiles, []byte) {
	t.Helper()
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(w, content); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	files, err := ReadVaultZIP(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	return files, buf.Bytes()
}

func TestVaultAttachmentIsCheckedOnRead(t *testing.T) {
	files, _ := vaultTestFiles(t)
	files["assets/x.png"].UncompressedSize64--
	notes, assets, err := ParseVault(files)
	if err != nil || len(notes) != 1 {
		t.Fatalf("planning read a corrupt attachment: %v", err)
	}
	err = ReadVaultEntry(assets["assets/x.png"], func(r io.Reader) error {
		_, err := io.Copy(io.Discard, r)
		return err
	})
	var problem *VaultIssue
	if !errors.As(err, &problem) || problem.Code != "baseline_import_invalid_zip" {
		t.Fatalf("forged size: %v", err)
	}
}

func TestVaultEntryErrorOrigin(t *testing.T) {
	files, data := vaultTestFiles(t)
	file := files["assets/x.png"]
	if err := ReadVaultEntry(file, func(io.Reader) error { return io.ErrUnexpectedEOF }); err != io.ErrUnexpectedEOF {
		t.Errorf("storage failure was misclassified: %v", err)
	}
	file.CRC32++
	err := ReadVaultEntry(file, func(r io.Reader) error {
		_, err := io.Copy(io.Discard, r)
		return fmt.Errorf("upload: %w", err)
	})
	var problem *VaultIssue
	if !errors.As(err, &problem) || problem.Code != "baseline_import_invalid_zip" {
		t.Errorf("wrapped checksum error: %v", err)
	}
	offset, err := files["Page.md"].DataOffset()
	if err != nil {
		t.Fatal(err)
	}
	data[offset] |= 0x06 // Deflate block type 3 is reserved.
	_, _, err = ParseVault(files)
	if !errors.As(err, &problem) || problem.Code != "baseline_import_invalid_zip" {
		t.Errorf("corrupt Deflate stream: %v", err)
	}
}

func TestVaultWindowsPathsAndAttachmentTypes(t *testing.T) {
	files, _ := makeVaultFiles(t, map[string]string{
		`Vault\Guide.md`: "Guide", `Vault\Guide\Start.md`: "Start", `Vault\assets\logo.PNG`: "image", `Vault\.hidden\Skip.md`: "",
		`Vault\image.tiff`: "ignored", `Vault\image.TIF`: "ignored", "Vault/empty.md/": "",
	})
	notes, assets, err := ParseVault(files)
	if err != nil || len(notes) != 2 || notes[1].ParentPath != "Guide.md" || len(assets) != 1 || assets["assets/logo.PNG"] == nil {
		t.Fatalf("Windows Vault: %+v %v %v", notes, assets, err)
	}
}

func TestVaultSlugBoundaries(t *testing.T) {
	if got := VaultSlug("_-Hello World-_"); got != "hello-world" {
		t.Fatal(got)
	}
	if got := VaultSlug(strings.Repeat("A", 62) + "-end"); got != strings.Repeat("a", 62) {
		t.Fatal(got)
	}
	files, _ := makeVaultFiles(t, map[string]string{"Page.md": "---\nlabrastro_slug: \"\"\n---\nBody"})
	_, _, err := ParseVault(files)
	var issue *VaultIssue
	if !errors.As(err, &issue) || issue.Code != "baseline_import_invalid_metadata" {
		t.Fatalf("empty slug: %v", err)
	}
}

func TestVaultDirectoryDepth(t *testing.T) {
	for _, leaf := range []string{"index.md", "Child.md"} {
		files, _ := makeVaultFiles(t, map[string]string{"Root.md": "", "A/B/C/D/E/F/" + leaf: ""})
		notes, _, err := ParseVault(files)
		if leaf == "index.md" {
			if err != nil || len(notes) != MaxWikiDepth+1 {
				t.Fatalf("directory index: %v %v", notes, err)
			}
		} else if issue, ok := errors.AsType[*VaultIssue](err); !ok || issue.Code != "baseline_tree_too_deep" {
			t.Fatalf("nested child: %v", err)
		}
	}
}
