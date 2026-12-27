package c4

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestCompilerReuseAndIdleExit(t *testing.T) {
	c := compiler{slot: make(chan struct{}, 1), idle: time.Minute}
	compile := func(id string) {
		t.Helper()
		var m C4CanvasModel
		err := c.compile(t.Context(), "specification { element system } model { "+id+" = system 'API' }", &m)
		if err != nil || len(m.Elements) != 1 || m.Elements[0].ID != id {
			t.Fatalf("compile %s: %v, %+v", id, err, m)
		}
	}
	compile("first")
	c.slot <- struct{}{}
	first := c.cmd
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := c.compile(ctx, "", nil); err != context.Canceled {
		t.Fatal(err)
	}
	<-c.slot
	compile("second")
	c.slot <- struct{}{}
	if c.cmd != first {
		t.Fatal("compiler restarted between requests")
	}
	c.timer.Reset(0)
	<-c.slot
	deadline := time.After(2 * time.Second)
	for {
		c.slot <- struct{}{}
		stopped := c.cmd == nil
		<-c.slot
		if stopped {
			if first.ProcessState == nil {
				t.Fatal("original process not reaped")
			}
			return
		}
		select {
		case <-deadline:
			t.Fatal("idle compiler still running")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestExternalRequiresTopLevelLeafSystem(t *testing.T) {
	const prefix = "## Map\n```c4\nspecification { element system element actor element container tag external }\nmodel {\n"
	for _, tc := range []struct {
		name, model, view string
		wantCodes         []string
	}{
		{"leaf system", "app = system { #external }", "", nil},
		{"actor", "user = actor { #external }", "", []string{"project.external"}},
		{"nested system", "app = system { child = system { #external } }", "views { view inside of app { include * } }", []string{"project.hierarchy", "project.external"}},
		{"parent system", "app = system { #external api = container }", "views { view inside of app { include * } }", []string{"project.external"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			model, err := Parse(t.Context(), Revision{PageSlug: "map"}, prefix+tc.model+"\n}\n"+tc.view+"\n```")
			if err != nil {
				t.Fatal(err)
			}
			if len(model.Diagnostics) != len(tc.wantCodes) {
				t.Fatalf("want %v, got %+v", tc.wantCodes, model.Diagnostics)
			}
			for i, d := range model.Diagnostics {
				if d.Code != tc.wantCodes[i] || d.PageSlug != "map" || d.Line != 5 {
					t.Fatalf("unexpected diagnostic: %+v", d)
				}
			}
		})
	}
}

func TestParseAndDiffZeroRegex(t *testing.T) {
	const page = "---\ntags: [api]\n---\n## Model\n```likec4\n" +
		`specification { element system element container element component tag contract }
model {
  app = system 'style' {
    api = container 'API' {
      service = component 'Service' {
        #contract
        metadata { path 'api' test 'api_test.go' clause 'BR-4' }
      }
    }
  }
  web = system 'Browser'
  web -> app.api 'calls'
}
` + "\n```\nText\n```c4\n" + `views {
  view index { include * }
  view api of app { include * }
  view components of app.api { include * }
}
` + "```"
	parse := func(number int32, markdown string) C4CanvasModel {
		t.Helper()
		m, err := Parse(t.Context(), Revision{Number: number, Latest: 3, PageSlug: "architecture"}, markdown)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	a := parse(2, page)
	if len(a.Diagnostics) > 0 || !a.Stale || len(a.Elements) != 4 || len(a.Views) != 3 || len(a.Edges) != 1 || a.Edges[0].Target != "app.api" || a.Views[0].Edges[0].Target != "app" {
		t.Fatalf("%+v", a)
	}
	draft := parse(0, strings.ReplaceAll(strings.Replace(page, "specification", "\ufeffspecification", 1), "\n", "\r\n"))
	if draft.SHA != a.SHA || len(Diff(a, draft).Elements) > 0 {
		t.Fatal("normalization changed identity")
	}
	if !a.SameSource("Updated notes\n"+strings.ReplaceAll(page, "\n", "\r\n")) || a.SameSource(strings.Replace(page, "path 'api'", "path 'pkg'", 1)) || a.SameSource("No model") {
		t.Fatal("history reuse must follow the normalized C4 source")
	}
	latest := parse(3, strings.NewReplacer("path 'api'", "path 'pkg'", "'calls'", "'reads'").Replace(page))
	if draft.Stale || latest.Stale {
		t.Fatalf("draft stale=%t, latest stale=%t", draft.Stale, latest.Stale)
	}
	diff := Diff(a, latest)
	if len(diff.Elements) != 1 || diff.Elements[0].After.ID != "app.api.service" || diff.Elements[0].Before.Metadata["clause"] != "BR-4" || diff.Elements[0].After.Metadata["path"] != "pkg" || len(diff.Edges) != 2 || diff.Edges[0].After.Label != "reads" || diff.Edges[1].Before.Label != "calls" {
		t.Fatal(diff)
	}
	for _, tc := range []struct{ before, after, code string }{
		{"view components of app.api", "view components", "project.drilldown"},
		{"include *", "include * autoLayout LeftRight", "project.forbidden"},
		{"api = container", "api = component", "project.hierarchy"},
		{"element system", "element bad element system", "project.kind"},
		{"include *", "include missing", "likec4."},
	} {
		invalid := parse(0, strings.Replace(page, tc.before, tc.after, 1))
		if len(invalid.Diagnostics) == 0 {
			t.Fatalf("%s accepted", tc.after)
		}
		d := invalid.Diagnostics[0]
		if !strings.HasPrefix(d.Code, tc.code) || d.PageSlug != "architecture" || d.Column < 1 || d.Line < 6 {
			t.Fatalf("%s: %+v", tc.after, d)
		}
		if tc.after == "include missing" && (strings.Split(page, "\n")[d.Line-1] != "  view index { include * }" || d.Column != 24) {
			t.Fatal(d)
		}
	}
}
