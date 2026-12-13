package engineering

import (
	"archive/zip"
	"bytes"
	"cmp"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

const (
	MaxVaultZIPBytes        = 128 << 20
	MaxVaultExpandedBytes   = 256 << 20
	MaxVaultEntries         = 4000
	MaxVaultAttachmentBytes = 64 << 20
	MaxVaultNoteBytes       = MaxWikiContentBytes + (64 << 10)
)

type VaultProblem struct {
	Code    string `json:"code"`
	Path    string `json:"path"`
	Message string `json:"message"`
}

func (p *VaultProblem) Error() string { return fmt.Sprintf("%s: %s", p.Path, p.Message) }

func vaultProblem(code, name, message string) *VaultProblem {
	return &VaultProblem{Code: code, Path: name, Message: message}
}

type VaultBudget struct {
	seen     map[string]bool
	expanded int64
}

func (b *VaultBudget) Add(name string, info fs.FileInfo) (bool, error) {
	if len(name) > 4096 || !utf8.ValidString(name) || strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return false, vaultProblem("baseline_import_unsafe_path", name, "Invalid archive path")
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == "" || part == "." || part == ".." {
			return false, vaultProblem("baseline_import_unsafe_path", name, "Invalid archive path")
		}
	}
	if !info.Mode().IsRegular() && !info.IsDir() {
		return false, vaultProblem("baseline_import_unsafe_path", name, "Expected a regular file or directory")
	}
	for part := range strings.SplitSeq(name, "/") {
		if strings.HasPrefix(part, ".") || strings.EqualFold(part, "__MACOSX") || strings.EqualFold(part, "Thumbs.db") {
			return false, nil
		}
	}
	if info.IsDir() {
		return true, nil
	}
	if b.seen == nil {
		b.seen = map[string]bool{}
	}
	key := strings.ToLower(name)
	if b.seen[key] {
		return false, vaultProblem("baseline_import_conflict", name, "Duplicate archive path")
	}
	b.seen[key] = true
	limit := int64(MaxVaultAttachmentBytes)
	if strings.EqualFold(path.Ext(name), ".md") {
		limit = MaxVaultNoteBytes
	}
	if len(b.seen) > MaxVaultEntries || info.Size() < 0 || info.Size() > min(limit, MaxVaultExpandedBytes-b.expanded) {
		return false, vaultProblem("baseline_import_too_large", name, "Entry exceeds the archive budget")
	}
	b.expanded += info.Size()
	return true, nil
}

func VaultAttachmentType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".svg":
		return "image/svg+xml"
	case ".avif":
		return "image/avif"
	case ".bmp":
		return "image/bmp"
	case ".ico":
		return "image/x-icon"
	case ".tiff", ".tif":
		return "image/tiff"
	case ".html", ".htm":
		return "text/html"
	default:
		return ""
	}
}

type VaultFiles map[string]*zip.File

// Track errors at the ZIP boundary, before storage can wrap them or return
// an unrelated write error of the same type.
type vaultEntryReader struct {
	io.LimitedReader
	invalid bool
}

func (r *vaultEntryReader) Read(p []byte) (int, error) {
	n, err := r.LimitedReader.Read(p)
	if err != nil && (err != io.EOF || r.N != 1) {
		r.invalid = true
	}
	return n, err
}

// Check EOF even for consumers that stop after the declared Content-Length.
func ReadVaultEntry(file *zip.File, consume func(io.Reader) error) error {
	src, err := file.Open()
	if err != nil {
		return vaultProblem("baseline_import_invalid_zip", file.Name, "Unable to open ZIP entry")
	}
	defer src.Close()
	reader := &vaultEntryReader{LimitedReader: io.LimitedReader{R: src, N: int64(file.UncompressedSize64) + 1}}
	err = consume(reader)
	if err == nil {
		n, end := reader.Read(make([]byte, 1))
		if n != 0 || end != io.EOF {
			reader.invalid = true
		}
	}
	if reader.invalid {
		return vaultProblem("baseline_import_invalid_zip", file.Name, "Invalid ZIP entry size or checksum")
	}
	return err
}

func ReadVaultZIP(input io.ReaderAt, size int64) (VaultFiles, error) {
	if size > MaxVaultZIPBytes {
		return nil, vaultProblem("baseline_import_too_large", "", "ZIP exceeds 128 MiB")
	}
	z, err := zip.NewReader(input, size)
	if err != nil && err != zip.ErrInsecurePath {
		return nil, vaultProblem("baseline_import_invalid_zip", "", "Invalid ZIP archive")
	}
	if len(z.File) > MaxVaultEntries {
		return nil, vaultProblem("baseline_import_too_large", "", "ZIP exceeds 4000 entries")
	}
	files := VaultFiles{}
	var budget VaultBudget
	for _, entry := range z.File {
		name := strings.TrimSuffix(entry.Name, "/")
		keep, err := budget.Add(name, entry.FileInfo())
		if err != nil {
			return nil, err
		}
		if keep && !entry.Mode().IsDir() && (strings.EqualFold(path.Ext(name), ".md") || VaultAttachmentType(name) != "") {
			files[name] = entry
		}
	}
	return files, nil
}

var vaultDeviceName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)`)

func SanitizeObsidianName(title, slug string) string {
	name := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`\/:*?"<>|[]#^`, r) {
			return '-'
		}
		return r
	}, title)
	name = strings.TrimRight(strings.Join(strings.Fields(name), " "), ". ")
	if name == "" {
		return slug
	}
	if strings.HasPrefix(name, ".") || vaultDeviceName.MatchString(name) {
		name = "_" + name
	}
	return strings.TrimRight(truncateVaultName(name, 80, 232), ". ")
}

func truncateVaultName(name string, maxRunes, maxBytes int) string {
	for i, r := range name {
		if maxRunes == 0 || i+utf8.RuneLen(r) > maxBytes {
			return name[:i]
		}
		maxRunes--
	}
	return name
}

func VaultUniqueName(used map[string]bool, stem, slug, ext string) string {
	name := stem + ext
	for i := 1; used[strings.ToLower(name)]; i++ {
		suffix := " (" + slug + ")"
		if i > 1 {
			suffix = " (" + slug + "-" + strconv.Itoa(i) + ")"
		}
		name = truncateVaultName(stem, 80-utf8.RuneCountInString(suffix), 232-len(suffix)) + suffix + ext
	}
	used[strings.ToLower(name)] = true
	return name
}

type VaultNote struct {
	Path, ParentPath     string
	Slug, Title, Content string
}

func vaultYAML(content string) (*yaml.Node, string) {
	mapping, _, _, end := splitWikiFrontmatter(content, len(content))
	if end == 0 {
		return &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}, content
	}
	return mapping, content[end:]
}

func vaultEncode(mapping *yaml.Node, body string) (string, error) {
	if len(mapping.Content) == 0 {
		return body, nil
	}
	var out bytes.Buffer
	encoder := yaml.NewEncoder(&out)
	encoder.SetIndent(2)
	if err := encoder.Encode(mapping); err != nil {
		return "", err
	}
	return "---\n" + out.String() + "---\n" + body, nil
}

// Strip reserved fields in both directions without interpreting user properties.
func stripVaultProperties(mapping *yaml.Node) *yaml.Node {
	var slug *yaml.Node
	fields := mapping.Content[:0]
	for i := 0; i < len(mapping.Content); i += 2 {
		key := mapping.Content[i].Value
		if key == "labrastro_slug" {
			slug = mapping.Content[i+1]
		}
		if !strings.HasPrefix(key, "labrastro_") {
			fields = append(fields, mapping.Content[i:i+2]...)
		}
	}
	mapping.Content = fields
	return slug
}

func EncodeVaultNote(content, slug string) (string, error) {
	mapping, body := vaultYAML(content)
	stripVaultProperties(mapping)
	for _, value := range []string{"labrastro_slug", slug} {
		mapping.Content = append(mapping.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: value})
	}
	return vaultEncode(mapping, body)
}

func parseVaultNote(name string, file *zip.File) (VaultNote, error) {
	note := VaultNote{Path: name, Title: strings.TrimSuffix(path.Base(name), path.Ext(name))}
	var data strings.Builder
	err := ReadVaultEntry(file, func(r io.Reader) error {
		_, err := io.Copy(&data, r)
		return err
	})
	if err != nil {
		return note, err
	}
	note.Content = data.String()
	if !utf8.ValidString(note.Content) || strings.ContainsRune(note.Content, 0) {
		return note, vaultProblem("baseline_import_invalid_content", name, "Markdown must be UTF-8 without NUL bytes")
	}
	mapping, body := vaultYAML(note.Content)
	count := len(mapping.Content)
	if slug := stripVaultProperties(mapping); slug != nil && (slug.Decode(&note.Slug) != nil || note.Slug != "" && !ValidSlug(note.Slug)) {
		return note, vaultProblem("baseline_import_invalid_metadata", name, "Invalid Vault slug")
	}
	if len(mapping.Content) != count {
		note.Content, err = vaultEncode(mapping, body)
	}
	return note, err
}

// EquivalentVaultContent ignores YAML emitter formatting when the body and
// parsed properties are identical, preserving the existing revision bytes.
func EquivalentVaultContent(a, b string) bool {
	if a == b {
		return true
	}
	am, ab := vaultYAML(a)
	bm, bb := vaultYAML(b)
	if ab != bb {
		return false
	}
	ac, aerr := vaultEncode(am, ab)
	bc, berr := vaultEncode(bm, bb)
	return aerr == nil && berr == nil && ac == bc
}

func ParseVault(files VaultFiles) ([]VaultNote, VaultFiles, error) {
	root := ""
	for name := range files {
		first, _, nested := strings.Cut(name, "/")
		if !nested || root != "" && first != root {
			root = ""
			break
		}
		root = first
	}
	if root != "" {
		root += "/"
	}
	notes := map[string]VaultNote{}
	assets := VaultFiles{}
	paths := map[string]string{}
	dirs := map[string]bool{}
	slugPaths := map[string]string{}
	for name, data := range files {
		name = strings.TrimPrefix(name, root)
		if !strings.EqualFold(path.Ext(name), ".md") {
			assets[name] = data
			continue
		}
		if strings.Count(name, "/") > MaxWikiDepth {
			return nil, nil, vaultProblem("baseline_tree_too_deep", name, "Vault directory is too deep")
		}
		note, err := parseVaultNote(name, data)
		if err != nil {
			return nil, nil, err
		}
		if err := ValidateContent(note.Content); err != nil {
			return nil, nil, vaultProblem("baseline_import_invalid_content", name, err.Error())
		}
		if prior, exists := slugPaths[note.Slug]; exists {
			return nil, nil, vaultProblem("baseline_import_conflict", name, "Duplicate page slug also present in "+prior)
		}
		if note.Slug != "" {
			slugPaths[note.Slug] = name
		}
		notes[name] = note
		paths[strings.ToLower(name)] = name
		for dir := path.Dir(name); dir != "."; dir = path.Dir(dir) {
			dirs[dir] = true
		}
	}
	if len(notes) == 0 {
		return nil, nil, vaultProblem("baseline_import_empty", "", "Vault contains no Markdown pages")
	}
	dirPage := map[string]string{".": ""}
	for _, dir := range slices.Sorted(maps.Keys(dirs)) {
		name := paths[strings.ToLower(dir+".md")]
		if name == "" {
			name = paths[strings.ToLower(path.Join(dir, "index.md"))]
		}
		if name == "" {
			name = dir + "/"
			notes[name] = VaultNote{Path: name, Title: path.Base(dir)}
		}
		dirPage[dir] = name
	}
	if len(notes) > MaxWikiPages {
		return nil, nil, vaultProblem("baseline_tree_too_large", "", "Vault exceeds the page limit")
	}
	children := map[string][]VaultNote{}
	for name, note := range notes {
		dir := path.Dir(strings.TrimSuffix(name, "/"))
		if dirPage[dir] == name {
			dir = path.Dir(dir)
		}
		note.ParentPath = dirPage[dir]
		if !ValidWikiTitle(note.Title) {
			return nil, nil, vaultProblem("baseline_import_invalid_title", name, "Invalid page title")
		}
		children[note.ParentPath] = append(children[note.ParentPath], note)
	}
	ordered := make([]VaultNote, 0, len(notes))
	var walk func(string, int) error
	walk = func(parent string, depth int) error {
		group := children[parent]
		if len(group) == 0 {
			return nil
		}
		if depth > MaxWikiDepth || len(group) > MaxWikiSiblings {
			return vaultProblem("baseline_tree_too_large", parent, "Vault exceeds the depth or sibling limit")
		}
		slices.SortFunc(group, func(a, b VaultNote) int {
			return cmp.Compare(a.Path, b.Path)
		})
		for _, note := range group {
			ordered = append(ordered, note)
			if err := walk(note.Path, depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	if err := walk("", 1); err != nil {
		return nil, nil, err
	}
	return ordered, assets, nil
}

func VaultSlug(title string) string {
	return strings.Trim(regexpSlugSeparators.ReplaceAllString(strings.ToLower(title), "-"), "-")
}

var regexpSlugSeparators = regexp.MustCompile(`[^a-z0-9_-]+`)
