package boundaries

import (
	"errors"
	"path"
	"strconv"
	"strings"
)

var ErrInvalidPatch = errors.New("invalid_boundary_patch")

// A hunk keeps its own line origin. In particular, a large @@ offset must
// never cause the server to allocate a buffer the size of the original file.
type hunk struct {
	start int
	lines []string
}

func patchPath(value, prefix string) string {
	value, _, _ = strings.Cut(value, "\t")
	if strings.HasPrefix(value, "\"") {
		value, _ = strconv.Unquote(value)
	}
	return strings.TrimPrefix(value, prefix)
}

func hunkRange(s string, sign byte) (int, int, error) {
	if len(s) < 2 || s[0] != sign {
		return 0, 0, ErrInvalidPatch
	}
	first, size, hasSize := strings.Cut(s[1:], ",")
	start, err := strconv.ParseInt(first, 10, 32)
	if err != nil || start < 0 {
		return 0, 0, ErrInvalidPatch
	}
	n := int64(1)
	if hasSize {
		n, err = strconv.ParseInt(size, 10, 32)
	}
	if err != nil || n < 0 || start == 0 && n > 0 {
		return 0, 0, ErrInvalidPatch
	}
	return int(start), int(n), nil
}

// PatchFiles consumes a unified diff without invoking git. Count both halves
// so an added line beginning with "++ " cannot become a new file header.
func PatchFiles(patch string) ([]File, error) {
	var files []File
	var current *File
	var old, renameFrom string
	var minus, plus int
	for raw := range strings.SplitSeq(patch, "\n") {
		line := strings.TrimSuffix(raw, "\r")
		switch {
		case strings.HasPrefix(line, "\\ No newline"):
			continue
		case minus != 0 || plus != 0:
			if line == "" {
				return nil, ErrInvalidPatch
			}
			h := &current.hunks[len(current.hunks)-1]
			switch line[0] {
			case '-', ' ':
				minus--
			case '+':
				// Keep AddedLines nil on a rename so all imports move with the file.
				if current.renamedFrom == "" {
					current.AddedLines = append(current.AddedLines, h.start+len(h.lines))
				}
			default:
				return nil, ErrInvalidPatch
			}
			if line[0] != '-' {
				h.lines = append(h.lines, line[1:])
				plus--
			}
			if minus < 0 || plus < 0 {
				return nil, ErrInvalidPatch
			}
		case renameFrom != "":
			rawTo, ok := strings.CutPrefix(line, "rename to ")
			to := patchPath(rawTo, "")
			if !ok || to == "" {
				return nil, ErrInvalidPatch
			}
			// Match git diff --no-renames. The extended headers also work
			// when quoting prevented the diff header from supplying a path.
			if current == nil {
				files = append(files, File{})
			}
			files[len(files)-1] = File{Path: renameFrom, Deleted: true}
			files = append(files, File{Path: to, renamedFrom: renameFrom})
			current, renameFrom = &files[len(files)-1], ""
		case strings.HasPrefix(line, "diff --git "):
			current, old = nil, ""
			// Preserve files without text hunks (binary or mode-only).
			if _, name, ok := strings.Cut(line, " b/"); ok {
				files = append(files, File{Path: name, AddedLines: []int{}})
				current = &files[len(files)-1]
			}
		case strings.HasPrefix(line, "rename from "):
			renameFrom = patchPath(line[len("rename from "):], "")
			if renameFrom == "" {
				return nil, ErrInvalidPatch
			}
		case strings.HasPrefix(line, "--- "):
			old = patchPath(line[4:], "a/")
		case strings.HasPrefix(line, "+++ "):
			if old == "" {
				return nil, ErrInvalidPatch
			}
			if current == nil || len(current.hunks) != 0 {
				files = append(files, File{AddedLines: []int{}})
				current = &files[len(files)-1]
			}
			current.Path = patchPath(line[4:], "b/")
			current.created = old == "/dev/null"
			if current.Path == "/dev/null" {
				current.Path, current.Deleted = old, true
			}
			old = ""
		case strings.HasPrefix(line, "@@ "):
			parts := strings.Fields(line)
			if current == nil || len(parts) < 4 || parts[3] != "@@" {
				return nil, ErrInvalidPatch
			}
			_, removed, err := hunkRange(parts[1], '-')
			if err != nil {
				return nil, err
			}
			start, added, err := hunkRange(parts[2], '+')
			if err != nil {
				return nil, err
			}
			minus, plus = removed, added
			current.hunks = append(current.hunks, hunk{start: start})
		}
	}
	if minus != 0 || plus != 0 || old != "" || renameFrom != "" || len(files) == 0 {
		return nil, ErrInvalidPatch
	}
	return files, nil
}

// Merge full sources or native parser output with the patch's authoritative
// line numbers. Extra entries supply manifests and contract test evidence.
func inputFiles(patch string, supplied []File) ([]File, error) {
	if patch == "" {
		return supplied, nil
	}
	files, err := PatchFiles(patch)
	if err != nil {
		return nil, err
	}
	index := map[string]int{}
	for i, file := range files {
		index[file.Path] = i
	}
	for _, file := range supplied {
		i, ok := index[file.Path]
		if !ok {
			file.ContextOnly = true
			files = append(files, file)
			continue
		}
		p := files[i]
		if file.Content != "" {
			lines := strings.Split(strings.ReplaceAll(file.Content, "\r\n", "\n"), "\n")
			for _, h := range p.hunks {
				for j, line := range h.lines {
					if h.start+j > len(lines) || lines[h.start+j-1] != line {
						return nil, ErrInvalidPatch
					}
				}
			}
		}
		p.Content, p.Imports, p.Tests = file.Content, file.Imports, file.Tests
		files[i] = p
	}
	return files, nil
}

func validPath(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.HasPrefix(name, "../") &&
		!path.IsAbs(name) && path.Clean(name) == name && !strings.ContainsAny(name, "\\:\x00")
}
