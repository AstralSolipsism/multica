package c4

import (
	"slices"
	"testing"
)

func TestOwnershipPathSegments(t *testing.T) {
	model := C4CanvasModel{Elements: []Element{
		{ID: "api", Metadata: map[string]any{"path": "api"}},
		{ID: "api.orders", Metadata: map[string]any{"path": []any{"./api/orders/", "pkg:shop/orders"}}},
	}}
	idx, err := NewOwnership(model)
	if err != nil {
		t.Fatal(err)
	}
	for input, want := range map[string]string{
		"api/orders": "api.orders", "api/orders-extra": "api", "api/other/../orders/a.go": "api.orders",
		`api\orders\handlers\a.go`: "api.orders", "pkg:shop/orders/v2": "api.orders",
		"shop/orders": "", "pkg:shop/orders-extra": "", "api-v2/orders": "",
	} {
		owner, err := idx.OwnerOf(input)
		if err != nil || want == "" && owner != nil || want != "" && (owner == nil || owner.FQN != want) {
			t.Errorf("OwnerOf(%q) = %+v, %v, want %q", input, owner, err, want)
		}
	}
	for _, p := range []string{"/api", "api/../../api", `C:\api`, `C:\..\api`, "pkg:../api"} {
		model.Elements[0].Metadata["path"] = p
		if _, err := NewOwnership(model); err != ErrInvalidPath {
			t.Errorf("accepted %q: %v", p, err)
		}
	}
	model.Elements[0].Metadata["path"] = "api//orders"
	if _, err := NewOwnership(model); err != ErrPathConflict {
		t.Fatal(err)
	}
}

func TestOwnershipEvolution(t *testing.T) {
	component := func(id string, paths ...string) Element {
		return Element{ID: id, Kind: "component", Metadata: map[string]any{"path": paths}}
	}
	index := func(n int32, elements ...Element) Ownership {
		t.Helper()
		idx, err := NewOwnership(C4CanvasModel{Revision: Revision{Number: n}, Elements: elements})
		if err != nil {
			t.Fatal(err)
		}
		return idx
	}
	before := index(1, component("old", "api", "ui"), component("existing"))
	active := before.Find("", "old").Reference()
	active.Advance(before, index(2, component("old", "updated")))
	if active.Status != "active" || active.LastVerified != 2 || !slices.Equal(active.CurrentPaths, []string{"updated"}) {
		t.Fatal(active)
	}
	renamed := index(2, component("new", "ui", "api"))
	ref := before.Find("", "old").Reference()
	ref.Advance(before, renamed)
	if ref.Status != "renamed" || ref.CurrentFQN != "new" || ref.LastVerified != 1 || !slices.Equal(ref.Paths, []string{"api", "ui"}) {
		t.Fatal(ref)
	}
	moved := index(3, component("new", "moved"))
	ref.Advance(renamed, moved)
	if ref.Status != "renamed" || !slices.Equal(ref.CurrentPaths, []string{"moved"}) || ref.LastVerified != 1 {
		t.Fatal(ref)
	}
	otherKind := component("new", "api", "ui")
	otherKind.Kind = "container"
	for name, after := range map[string]Ownership{
		"split":        index(2, component("a", "api"), component("b", "ui")),
		"partial":      index(2, component("new", "api")),
		"changed set":  index(2, component("new", "api", "extra")),
		"existing":     index(2, component("existing", "api", "ui")),
		"changed kind": index(2, otherKind),
		"deleted":      index(2),
	} {
		r := before.Find("", "old").Reference()
		r.Advance(before, after)
		if r.Status != "deleted" || r.CurrentFQN != "" || len(r.CurrentPaths) != 0 || r.LastVerified != 1 {
			t.Errorf("%s: %+v", name, r)
		}
	}
	noPath := before.Find("", "existing").Reference()
	noPath.Advance(before, renamed)
	noPath.Advance(renamed, index(3, component("existing")))
	if noPath.Status != "deleted" || noPath.LastVerified != 1 {
		t.Fatal(noPath)
	}
	r := before.Find("", "old").Reference()
	r.Advance(index(1), renamed)
	if r.Status != "deleted" {
		t.Fatal(r)
	}
}
