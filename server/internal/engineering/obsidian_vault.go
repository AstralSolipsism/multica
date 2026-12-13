package engineering

import (
	"archive/zip"
	"bytes"
	"cmp"
	"fmt"
	"io"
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

func ValidateVaultPath(name string) error {
	if len(name) > 4096 || !utf8.ValidString(name) || strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return vaultProblem("baseline_import_unsafe_path", name, "Invalid archive path")
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == "" || part == "." || part == ".." {
			return vaultProblem("baseline_import_unsafe_path", name, "Invalid archive path")
		}
	}
	return nil
}

func IgnoreVaultPath(name string) bool {
	for part := range strings.SplitSeq(name, "/") {
		if strings.HasPrefix(part, ".") || strings.EqualFold(part, "__MACOSX") || strings.EqualFold(part, "Thumbs.db") {
			return true
		}
	}
	return false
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

// ReadVaultZIP bounds the actual decompressed data and works on ReaderAt so
// multipart uploads and local archives can be read directly from disk.
func ReadVaultZIP(input io.ReaderAt, size int64) (map[string][]byte, error) {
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
	files := make(map[string][]byte)
	seen := make(map[string]bool)
	remaining := int64(MaxVaultExpandedBytes)
	for _, entry := range z.File {
		name := strings.TrimSuffix(entry.Name, "/")
		if err := ValidateVaultPath(name); err != nil {
			return nil, err
		}
		if !entry.Mode().IsRegular() && !entry.Mode().IsDir() {
			return nil, vaultProblem("baseline_import_unsafe_path", name, "ZIP entries must be regular files or directories")
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		key := strings.ToLower(name)
		if seen[key] {
			return nil, vaultProblem("baseline_import_conflict", name, "Duplicate archive path")
		}
		seen[key] = true
		if IgnoreVaultPath(name) {
			continue
		}
		limit := min(int64(MaxVaultAttachmentBytes), remaining)
		if strings.EqualFold(path.Ext(name), ".md") {
			limit = min(int64(MaxVaultNoteBytes), remaining)
		}
		if entry.UncompressedSize64 > uint64(limit) {
			return nil, vaultProblem("baseline_import_too_large", name, "Entry exceeds the decompressed size limit")
		}
		reader, err := entry.Open()
		if err != nil {
			return nil, vaultProblem("baseline_import_invalid_zip", name, "Unable to open ZIP entry")
		}
		data, err := io.ReadAll(io.LimitReader(reader, limit+1))
		reader.Close()
		if err != nil || int64(len(data)) > limit {
			return nil, vaultProblem("baseline_import_invalid_zip", name, "Unable to decompress ZIP entry within its size limit")
		}
		remaining -= int64(len(data))
		if strings.EqualFold(path.Ext(name), ".md") || VaultAttachmentType(name) != "" {
			files[name] = data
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
	Position             *int32
	Assets               map[string]string // ZIP path -> page attachment filename
	Links                map[string]string // exported link target -> original wiki reference
}

// The title and stem allow an unedited, sanitized path to round-trip the
// original title while an Obsidian file rename still changes the title.
type vaultMetadata struct {
	Slug        string            `yaml:"labrastro_slug,omitempty"`
	Title       string            `yaml:"labrastro_title,omitempty"`
	Stem        string            `yaml:"labrastro_stem,omitempty"`
	Position    *int32            `yaml:"labrastro_position,omitempty"`
	Assets      map[string]string `yaml:"labrastro_assets,omitempty"`
	AddedAlias  bool              `yaml:"labrastro_added_alias,omitempty"`
	EmptyHeader bool              `yaml:"labrastro_empty_header,omitempty"`
	Links       map[string]string `yaml:"labrastro_links,omitempty"`
	AliasForm   string            `yaml:"labrastro_alias_form,omitempty"`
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

func EncodeVaultNote(note VaultNote, stem string) (string, error) {
	mapping, body := vaultYAML(note.Content)
	meta := vaultMetadata{Slug: note.Slug, Title: note.Title, Stem: stem, Position: note.Position, Assets: note.Assets, Links: note.Links,
		EmptyHeader: body != note.Content && len(mapping.Content) == 0}
	if !strings.EqualFold(stem, note.Slug) {
		var aliases *yaml.Node
		for i := 0; i < len(mapping.Content); i += 2 {
			if mapping.Content[i].Value == "aliases" {
				aliases = mapping.Content[i+1]
				break
			}
		}
		if aliases == nil {
			aliases = &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
			mapping.Content = append(mapping.Content, vaultString("aliases"), aliases)
			meta.AliasForm = "absent"
		} else if aliases.Kind == yaml.ScalarNode && aliases.Tag == "!!str" {
			if aliases.Value != note.Slug {
				original := *aliases
				*aliases = yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq", Content: []*yaml.Node{&original}}
				meta.AliasForm = "scalar"
			}
		}
		if aliases.Kind == yaml.SequenceNode && !slices.Contains(frontmatterStrings(aliases, false), note.Slug) {
			aliases.Content = append(aliases.Content, vaultString(note.Slug))
			meta.AddedAlias = true
		}
	}
	var fields yaml.Node
	if err := fields.Encode(meta); err != nil {
		return "", err
	}
	business := mapping.Content[:0]
	for i := 0; i < len(mapping.Content); i += 2 {
		if !strings.HasPrefix(mapping.Content[i].Value, "labrastro_") {
			business = append(business, mapping.Content[i:i+2]...)
		}
	}
	mapping.Content = append(business, fields.Content...)
	return vaultEncode(mapping, body)
}

func vaultString(value string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: value}
}

func parseVaultNote(name string, data []byte) (VaultNote, error) {
	stem := strings.TrimSuffix(path.Base(name), path.Ext(name))
	note := VaultNote{Path: name, Title: stem, Content: string(data), Assets: map[string]string{}}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return note, vaultProblem("baseline_import_invalid_content", name, "Markdown must be UTF-8 without NUL bytes")
	}
	mapping, body := vaultYAML(note.Content)
	metaNode := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	business := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	for i := 0; i < len(mapping.Content); i += 2 {
		dest := business
		if strings.HasPrefix(mapping.Content[i].Value, "labrastro_") {
			dest = metaNode
		}
		dest.Content = append(dest.Content, mapping.Content[i:i+2]...)
	}
	if len(metaNode.Content) == 0 {
		return note, nil
	}
	var meta vaultMetadata
	if err := metaNode.Decode(&meta); err != nil || meta.Slug != "" && !ValidSlug(meta.Slug) || meta.Position != nil && *meta.Position < 0 {
		return note, vaultProblem("baseline_import_invalid_metadata", name, "Invalid Vault metadata")
	}
	note.Slug, note.Position, note.Links = meta.Slug, meta.Position, meta.Links
	if meta.Stem == stem && meta.Title != "" {
		note.Title = meta.Title
	}
	for asset, filename := range meta.Assets {
		if ValidateVaultPath(asset) != nil || ValidateVaultPath(filename) != nil || path.Base(filename) != filename {
			return note, vaultProblem("baseline_import_unsafe_path", name, "Invalid attachment metadata path")
		}
		note.Assets[asset] = filename
	}
	if meta.AddedAlias {
		for i := 0; i < len(business.Content); i += 2 {
			aliases := business.Content[i+1]
			if business.Content[i].Value != "aliases" || aliases.Kind != yaml.SequenceNode {
				continue
			}
			aliases.Content = slices.DeleteFunc(aliases.Content, func(node *yaml.Node) bool { return node.Kind == yaml.ScalarNode && node.Value == note.Slug })
			if len(aliases.Content) == 0 && meta.AliasForm == "absent" {
				business.Content = slices.Delete(business.Content, i, i+2)
			} else if len(aliases.Content) == 1 && meta.AliasForm == "scalar" {
				business.Content[i+1] = aliases.Content[0]
			}
			break
		}
	}
	if meta.EmptyHeader && len(business.Content) == 0 {
		note.Content = "---\n---\n" + body
		return note, nil
	}
	var err error
	note.Content, err = vaultEncode(business, body)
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

func ParseVault(files map[string][]byte) ([]VaultNote, map[string][]byte, error) {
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
	assets := map[string][]byte{}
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
	directories := make([]string, 0, len(dirs))
	for dir := range dirs {
		directories = append(directories, dir)
	}
	slices.Sort(directories)
	for _, dir := range directories {
		name := paths[strings.ToLower(dir+".md")]
		if name == "" {
			name = paths[strings.ToLower(path.Join(dir, "index.md"))]
		}
		if name == "" {
			name = dir + "/"
			notes[name] = VaultNote{Path: name, Title: path.Base(dir), Assets: map[string]string{}}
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
			if a.Position != nil && b.Position != nil {
				if diff := cmp.Compare(*a.Position, *b.Position); diff != 0 {
					return diff
				}
			} else if a.Position != nil || b.Position != nil {
				if a.Position != nil {
					return -1
				}
				return 1
			}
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
