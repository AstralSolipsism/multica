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
		if _, err, code := executeBaseline(t, "c4", "components", baselineTestProject, flag, value, "--revision", "3", "--page", "map"); code != 0 {
			t.Fatal(err)
		}
		got := calls()
		last := got[len(got)-1]
		if last.Path != "/api/projects/"+baselineTestProject+"/baseline/c4/components" || last.Query.Get("kind") != strings.TrimPrefix(flag, "--") ||
			last.Query.Get("query") != value || last.Query.Get("revision") != "3" || last.Query.Get("page") != "map" {
			t.Fatal(last)
		}
	}
	if _, _, code := executeBaseline(t, "c4", "components", baselineTestProject, "--component", "app", "--path", "api"); code == 0 {
		t.Fatal("ambiguous component lookup")
	}
}

func TestBaselineC4ReadOnly(t *testing.T) {
	const path = "/api/projects/" + baselineTestProject + "/baseline/pages/map/c4"
	const snapshot = "// read-only\nmodel {}\n"
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.URL.Path == path+"/export" {
			fmt.Fprint(w, snapshot)
		} else {
			fmt.Fprint(w, `{"source_sha256":"abc","diagnostics":[],"views":[]}`)
		}
	})
	for i, tc := range []struct {
		action, suffix, query string
		flags                 []string
	}{
		{"validate", "", "revision=2", []string{"--revision", "2"}},
		{"inspect", "", "revision=2&view=orders%2Bapi", []string{"--revision", "2", "--view", "orders+api"}},
		{"diff", "/diff", "from=1&to=2", []string{"--from", "1", "--to", "2"}},
		{"export", "/export", "format=c4&revision=2", []string{"--revision", "2"}},
	} {
		args := []string{"c4", tc.action, baselineTestProject, "--page", "map"}
		out, stderr, code := executeBaseline(t, append(args, tc.flags...)...)
		got := calls()
		if code != 0 || len(got) != i+1 || got[i].Method != "GET" || got[i].Path != path+tc.suffix || got[i].Query.Encode() != tc.query {
			t.Fatalf("%s: %v %s %+v", tc.action, code, stderr, got)
		}
		if tc.action == "export" {
			if out != snapshot {
				t.Fatal(out)
			}
		} else if baselineJSON(t, out)["source_sha256"] != "abc" {
			t.Fatal(out)
		}
	}
}

func TestBaselineC4Validation(t *testing.T) {
	file := writeBaselineInput(t, "invalid")
	_, calls := serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.Method == "POST" {
			fmt.Fprint(w, `{"source_sha256":"abc","diagnostics":[{"line":3}]}`)
			return
		}
		fmt.Fprint(w, `{"source_sha256":"","diagnostics":[]}`)
	})
	args := []string{"c4", "validate", baselineTestProject, "--page", "map"}
	out, stderr, code := executeBaseline(t, append(args, "--content-file", file)...)
	if code != 1 || !strings.Contains(stderr, "invalid") || len(baselineJSON(t, out)["diagnostics"].([]any)) != 1 {
		t.Fatal(code, out, stderr)
	}
	if got := calls(); len(got) != 1 || got[0].Path != "/api/projects/"+baselineTestProject+"/baseline/c4/validate" ||
		got[0].Body["page_slug"] != "map" || got[0].Body["content_markdown"] != "invalid" {
		t.Fatal(got)
	}
	if _, _, code := executeBaseline(t, args...); code != 1 {
		t.Fatal("accepted missing model")
	}
	for _, flags := range [][]string{{"--output", "text"}, {"--content-file", "missing"}, {"--content-file", file, "--revision", "1"}} {
		if _, _, code := executeBaseline(t, append(args, flags...)...); code != 2 || len(calls()) != 2 {
			t.Fatal(flags, code, calls())
		}
	}
}

func TestBaselineC4RequestErrors(t *testing.T) {
	file := writeBaselineInput(t, "draft")
	serveBaseline(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.URL.Query().Get("revision") == "1" {
			fmt.Fprint(w, `{"diagnostics":"unexpected"}`)
			return
		}
		if r.Method == "POST" {
			baselineWriteJSON(w, 503, map[string]any{"code": "c4_compiler_unavailable"})
			return
		}
		baselineWriteJSON(w, 404, map[string]any{"code": "c4_missing"})
	})
	for _, action := range []string{"inspect", "export"} {
		if out, err, code := executeBaseline(t, "c4", action, baselineTestProject, "--page", "map"); code != 2 || out != "" || !strings.Contains(err, "c4_missing") {
			t.Fatal(action, code, out, err)
		}
	}
	if out, err, code := executeBaseline(t, "c4", "validate", baselineTestProject, "--page", "map", "--content-file", file); code != 1 || out != "" || !strings.Contains(err, "c4_compiler_unavailable") {
		t.Fatal(code, out, err)
	}
	if _, err, code := executeBaseline(t, "c4", "validate", baselineTestProject, "--page", "map", "--revision", "1"); code != 1 || !strings.Contains(err, "invalid C4 validation response") {
		t.Fatal(code, err)
	}
	if _, err, code := executeBaseline(t, "c4", "components", ""); code != 2 || !strings.Contains(err, "project id") {
		t.Fatal(code, err)
	}
	t.Setenv("MULTICA_AGENT_ID", "test-agent")
	t.Setenv("MULTICA_TOKEN", "invalid")
	if _, err, code := executeBaseline(t, "c4", "components", baselineTestProject); code != 1 || !strings.Contains(err, "MULTICA_TOKEN") {
		t.Fatal(code, err)
	}
}
