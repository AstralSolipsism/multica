package main

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestBaselineC4Components(t *testing.T) {
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		fmt.Fprint(w, `{"items":[]}`)
	})
	for flag, value := range map[string]string{"--clause": "rules#BR-4", "--component": "shop.api", "--path": "api/a+b/file.go"} {
		if _, err, code := executeBaseline(t, "c4", "components", baselineTestProject, flag, value, "--revision", "3"); code != 0 {
			t.Fatal(err)
		}
		got := calls()
		last := got[len(got)-1]
		if last.Path != "/api/projects/"+baselineTestProject+"/baseline/c4/components" || last.Query.Get("kind") != strings.TrimPrefix(flag, "--") ||
			last.Query.Get("query") != value || last.Query.Get("revision") != "3" {
			t.Fatal(last)
		}
	}
	if _, _, code := executeBaseline(t, "c4", "components", baselineTestProject, "--component", "app", "--path", "api"); code == 0 {
		t.Fatal("ambiguous component lookup")
	}
}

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
