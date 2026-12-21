package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/pflag"
)

// inspirationCLICall is one request the CLI sent, as the proxy would see it.
type inspirationCLICall struct {
	Method, Path, Query string
	Header              http.Header
	Body                json.RawMessage
}

// inspirationCLI is a stand-in for the proxy's /api/inspiration routes: it
// records the request and answers as the test decides.
type inspirationCLI struct {
	mu     sync.Mutex
	calls  []inspirationCLICall
	answer func(call inspirationCLICall) (int, string)
}

func newInspirationCLI(t *testing.T, answer func(inspirationCLICall) (int, string)) *inspirationCLI {
	t.Helper()
	c := &inspirationCLI{answer: answer}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		// EscapedPath, as the CLI sent it: an id with a space must arrive encoded.
		call := inspirationCLICall{Method: r.Method, Path: r.URL.EscapedPath(), Query: r.URL.RawQuery, Header: r.Header.Clone(), Body: body}
		c.mu.Lock()
		c.calls = append(c.calls, call)
		answer := c.answer
		c.mu.Unlock()
		status, payload := answer(call)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "mat_insp-test")
	t.Setenv("MULTICA_AGENT_ID", "agent-1")
	t.Setenv("MULTICA_TASK_ID", "task-1")
	return c
}

func (c *inspirationCLI) recorded() []inspirationCLICall {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]inspirationCLICall(nil), c.calls...)
}

func okInspiration(payload string) func(inspirationCLICall) (int, string) {
	return func(inspirationCLICall) (int, string) { return http.StatusOK, payload }
}

// runInspiration resolves args against the real command tree, applies the
// flags they name, validates what `multica` itself would, and runs that one
// command, capturing stdout. Every flag is reset first so a case sees only
// what it passed.
func runInspiration(t *testing.T, args ...string) (string, error) {
	t.Helper()
	target, rest, err := inspirationCmd.Find(args)
	if err != nil {
		return "", err
	}
	target.Flags().VisitAll(func(f *pflag.Flag) {
		if f.Value.Type() == "stringSlice" {
			// A slice keeps appending across Set calls, so it takes a fresh
			// value rather than a reset.
			fresh := pflag.NewFlagSet("reset", pflag.ContinueOnError)
			fresh.StringSlice(f.Name, nil, "")
			f.Value = fresh.Lookup(f.Name).Value
		} else {
			_ = f.Value.Set(f.DefValue)
		}
		f.Changed = false
	})
	var positional []string
	for i := 0; i < len(rest); i++ {
		if !strings.HasPrefix(rest[i], "--") {
			positional = append(positional, rest[i])
			continue
		}
		name, value, _ := strings.Cut(strings.TrimPrefix(rest[i], "--"), "=")
		flag := target.Flags().Lookup(name)
		if flag == nil {
			t.Fatalf("unknown flag --%s", name)
		}
		if value == "" && flag.Value.Type() == "bool" {
			value = "true"
		} else if value == "" && i+1 < len(rest) && !strings.HasPrefix(rest[i+1], "--") {
			i++
			value = rest[i]
		}
		if err := target.Flags().Set(name, value); err != nil {
			t.Fatalf("--%s: %v", name, err)
		}
	}
	return captureStdout(t, func() error {
		if err := target.ValidateRequiredFlags(); err != nil {
			return err
		}
		return target.RunE(target, positional)
	})
}

// sameJSON reports whether two JSON documents mean the same thing: key order
// is not part of the contract.
func sameJSON(a, b string) bool {
	var x, y any
	return json.Unmarshal([]byte(a), &x) == nil && json.Unmarshal([]byte(b), &y) == nil && reflect.DeepEqual(x, y)
}

func TestInspirationCLI_ReadCommandsHitTheProxyPaths(t *testing.T) {
	const items = `[{"item_key":"douyin:1","content_type":"video","title":"T","category":"C"}]`
	c := newInspirationCLI(t, okInspiration(items))
	for _, tc := range []struct {
		args     []string
		wantPath string
	}{
		{[]string{"status"}, "/api/inspiration/status"},
		{[]string{"list"}, "/api/inspiration/items"},
		{[]string{"list", "--category", "音乐/复调", "--concept", "fugue", "--type", "video", "--limit", "5", "--offset", "10"},
			"/api/inspiration/items?category=%E9%9F%B3%E4%B9%90%2F%E5%A4%8D%E8%B0%83&concept_id=fugue&content_type=video&limit=5&offset=10"},
		{[]string{"search", "复调 卡农", "--limit", "3"}, "/api/inspiration/items?limit=3&q=%E5%A4%8D%E8%B0%83+%E5%8D%A1%E5%86%9C"},
		{[]string{"item", "douyin/abc"}, "/api/inspiration/items/douyin/abc"},
		{[]string{"item", "x y/1"}, "/api/inspiration/items/x%20y/1"},
		{[]string{"ingest", "jobs"}, "/api/inspiration/ingest/jobs"},
		{[]string{"ingest", "jobs", "--all"}, "/api/inspiration/ingest/jobs?scope=all"},
		{[]string{"concept", "list"}, "/api/inspiration/concepts"},
		{[]string{"concept", "get", "fugue"}, "/api/inspiration/concepts/fugue"},
		{[]string{"review", "list"}, "/api/inspiration/review?kind=all"},
		{[]string{"review", "list", "--kind", "mount"}, "/api/inspiration/review?kind=mount"},
		{[]string{"my-submissions"}, "/api/inspiration/my-submissions"},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			before := len(c.recorded())
			out, err := runInspiration(t, append(tc.args, "--output", "json")...)
			if err != nil {
				t.Fatalf("run: %v", err)
			}
			if !sameJSON(out, items) {
				t.Fatalf("stdout = %q, want the library's JSON with item_key kept", out)
			}
			calls := c.recorded()
			if len(calls) != before+1 {
				t.Fatalf("requests = %d, want one", len(calls)-before)
			}
			call := calls[before]
			wantPath, wantQuery, _ := strings.Cut(tc.wantPath, "?")
			if call.Method != http.MethodGet || call.Path != wantPath || call.Query != wantQuery {
				t.Fatalf("request = %s %s?%s, want GET %s", call.Method, call.Path, call.Query, tc.wantPath)
			}
			if call.Header.Get("X-Workspace-ID") != "ws-1" || call.Header.Get("Authorization") != "Bearer mat_insp-test" {
				t.Fatalf("lost the workspace or the task credential: %v", call.Header)
			}
		})
	}
}

func TestInspirationCLI_WriteCommandsSendTheContractBodies(t *testing.T) {
	c := newInspirationCLI(t, okInspiration(`{"operation_id":"op_1","item_key":"douyin:1","summary":["approved item:a"]}`))
	note := filepath.Join(t.TempDir(), "share.txt")
	if err := os.WriteFile(note, []byte("  https://example.com/s/1 复调分享  "), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		args       []string
		wantMethod string
		wantPath   string
		wantBody   string
	}{
		{[]string{"ingest", "--input", "https://example.com/s/1", "--note", "n"}, http.MethodPost, "/api/inspiration/ingest", `{"input":"https://example.com/s/1","note":"n"}`},
		{[]string{"ingest", "--file", note}, http.MethodPost, "/api/inspiration/ingest", `{"input":"https://example.com/s/1 复调分享","note":""}`},
		{[]string{"concept", "create", "--id", "fugue", "--title", "Fugue", "--category", "音乐/复调", "--definition", "D", "--scenario", "a", "--scenario", "b", "--related", "hitstop"},
			http.MethodPost, "/api/inspiration/concepts", `{"concept_id":"fugue","title":"Fugue","category":"音乐/复调","definition":"D","scenarios":["a","b"],"related_concepts":["hitstop"]}`},
		{[]string{"concept", "create", "--title", "Fugue", "--category", "音乐"}, http.MethodPost, "/api/inspiration/concepts", `{"title":"Fugue","category":"音乐"}`},
		{[]string{"concept", "update", "fugue", "--definition", "D2"}, http.MethodPut, "/api/inspiration/concepts/fugue", `{"definition":"D2"}`},
		{[]string{"mount", "fugue", "--item", "douyin:1", "--note", "n", "--start", "1.5", "--end", "9", "--paragraph", "2"},
			http.MethodPost, "/api/inspiration/concepts/fugue/mount", `{"item_key":"douyin:1","note":"n","start_seconds":1.5,"end_seconds":9,"highlight_paragraph":2}`},
		{[]string{"mount", "fugue", "--item", "douyin:1"}, http.MethodPost, "/api/inspiration/concepts/fugue/mount", `{"item_key":"douyin:1"}`},
		{[]string{"unmount", "fugue", "--item", "douyin:1"}, http.MethodPost, "/api/inspiration/concepts/fugue/unmount", `{"item_key":"douyin:1"}`},
		{[]string{"review", "decide", "--id", "item:douyin:1", "--action", "reclassify", "--category", "音乐/复调"},
			http.MethodPost, "/api/inspiration/review/decide", `{"review_id":"item:douyin:1","action":"reclassify","category":"音乐/复调"}`},
		{[]string{"review", "decide", "--id", "mount:fugue:douyin:1", "--action", "reject", "--reason", ""},
			http.MethodPost, "/api/inspiration/review/decide", `{"review_id":"mount:fugue:douyin:1","action":"reject","reject_reason":""}`},
		{[]string{"review", "decide", "--id", "catprop:1", "--action", "approve"}, http.MethodPost, "/api/inspiration/review/decide", `{"review_id":"catprop:1","action":"approve"}`},
		{[]string{"review", "batch-approve", "item:a", "item:b"}, http.MethodPost, "/api/inspiration/review/batch-approve", `{"review_ids":["item:a","item:b"]}`},
		{[]string{"dismiss", "--key", "ingest:a", "--key", "mount:b"}, http.MethodPost, "/api/inspiration/my-submissions/dismiss", `{"record_keys":["ingest:a","mount:b"]}`},
		{[]string{"dismiss", "--all-closed"}, http.MethodPost, "/api/inspiration/my-submissions/dismiss", `{"all_closed":true}`},
		{[]string{"undo", "op_1"}, http.MethodPost, "/api/inspiration/operations/op_1/undo", `{}`},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			before := len(c.recorded())
			out, err := runInspiration(t, append(tc.args, "--output", "json")...)
			if err != nil {
				t.Fatalf("run: %v", err)
			}
			var receipt map[string]any
			if json.Unmarshal([]byte(out), &receipt) != nil || receipt["operation_id"] != "op_1" || receipt["item_key"] != "douyin:1" {
				t.Fatalf("stdout = %q, want the receipt with operation_id and item_key", out)
			}
			calls := c.recorded()
			if len(calls) != before+1 {
				t.Fatalf("requests = %d, want one", len(calls)-before)
			}
			call := calls[before]
			if call.Method != tc.wantMethod || call.Path != tc.wantPath || call.Query != "" || !sameJSON(string(call.Body), tc.wantBody) || call.Header.Get("Content-Type") != "application/json" {
				t.Fatalf("request = %s %s body %s, want %s %s body %s", call.Method, call.Path, call.Body, tc.wantMethod, tc.wantPath, tc.wantBody)
			}
		})
	}
}

func TestInspirationCLI_RefusesBadArgumentsBeforeSending(t *testing.T) {
	c := newInspirationCLI(t, okInspiration(`{}`))
	for _, args := range []string{
		"ingest --input x --file y",
		"ingest --file missing.txt",
		"item abc",
		"item a/b/c",
		"ingest",
		"concept create --title T",
		"concept update fugue",
		"mount fugue",
		"unmount fugue",
		"review decide --id item:a",
		"review decide --id item:a --action reclassify",
		"review decide --id item:a --action delete",
		"review list --kind bogus",
		"list --type bogus",
		"dismiss",
		"dismiss --key a --all-closed",
		"status --output yaml",
	} {
		t.Run(args, func(t *testing.T) {
			before := len(c.recorded())
			if out, err := runInspiration(t, strings.Fields(args)...); err == nil {
				t.Fatalf("stdout = %q, want an error", out)
			}
			if calls := c.recorded(); len(calls) != before {
				t.Fatalf("sent: %+v", calls[before:])
			}
		})
	}
}

func TestInspirationCLI_TableOutput(t *testing.T) {
	newInspirationCLI(t, okInspiration(`[{"item_key":"douyin:1","content_type":"video","title":"T","category":"C","extra":{"a":1}}]`))
	out, err := runInspiration(t, "list")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"ITEM_KEY", "CONTENT_TYPE", "douyin:1", "video", "T", "C"} {
		if !strings.Contains(out, want) {
			t.Errorf("table output lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "extra") {
		t.Errorf("table output lists unknown columns:\n%s", out)
	}

	// A single object prints as indented JSON; an empty list says so.
	newInspirationCLI(t, okInspiration(`{"concept_id":"fugue","title":"Fugue"}`))
	if out, err = runInspiration(t, "concept", "get", "fugue"); err != nil || !strings.Contains(out, `"title": "Fugue"`) {
		t.Fatalf("object output = %q, %v", out, err)
	}
	newInspirationCLI(t, okInspiration(`{"items":[]}`))
	if out, err = runInspiration(t, "list"); err != nil || out != "" {
		t.Fatalf("empty list output = %q, %v, want nothing on stdout", out, err)
	}
}

// The server's refusal says who has to act; the CLI passes that on rather
// than a generic "forbidden", so an agent can relay it.
func TestInspirationCLI_RefusalKeepsTheServersWords(t *testing.T) {
	newInspirationCLI(t, func(inspirationCLICall) (int, string) {
		return http.StatusForbidden, `{"code":"admin_required","message":"reviewing is reserved for workspace admins","caller":{"user_id":"u1","name":"N","role":"member"}}`
	})
	_, err := runInspiration(t, "review", "list", "--output", "json")
	if err == nil {
		t.Fatal("a refused review list succeeded")
	}
	if msg := cli.FormatError(err, false); !strings.Contains(msg, "reviewing is reserved for workspace admins") {
		t.Fatalf("error = %q, want the server's message", msg)
	}
	var httpErr *cli.HTTPError
	if !errors.As(err, &httpErr) || httpErr.StatusCode != http.StatusForbidden {
		t.Fatalf("the underlying HTTP error was lost: %v", err)
	}
}
