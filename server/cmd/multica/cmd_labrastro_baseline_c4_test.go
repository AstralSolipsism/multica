package main

import (
	"fmt"
	"net/http"
	"testing"
)

func TestBaselineC4ReadOnly(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.Method == "POST" {
			fmt.Fprint(w, `{"diagnostics":[{"line":3}]}`)
			return
		}
		fmt.Fprint(w, "// snapshot")
	})
	if out, err, exit := executeBaseline(t, "c4", "export", baselineTestProject, "--page", "map", "--revision", "2"); exit != 0 || out != "// snapshot" {
		t.Fatal(out, err)
	}
	file := writeBaselineInput(t, "invalid")
	if _, _, exit := executeBaseline(t, "c4", "validate", baselineTestProject, "--page", "map", "--content-file", file); exit == 0 {
		t.Fatal("accepted invalid draft")
	}
	got := calls()
	base := "/api/projects/" + baselineTestProject + "/baseline"
	if len(got) != 2 || got[0].Path != base+"/pages/map/c4/export" || got[0].Query.Get("revision") != "2" || got[1].Path != base+"/c4/validate" || got[1].Body["content_markdown"] != "invalid" {
		t.Fatal(got)
	}
}
