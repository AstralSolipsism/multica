package c4

import "testing"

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
