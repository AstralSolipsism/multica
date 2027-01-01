package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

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
		switch f.Value.Type() {
		case "stringSlice", "stringArray":
			// Both keep appending across Set calls, so they take a fresh
			// value rather than a reset.
			fresh := pflag.NewFlagSet("reset", pflag.ContinueOnError)
			if f.Value.Type() == "stringSlice" {
				fresh.StringSlice(f.Name, nil, "")
			} else {
				fresh.StringArray(f.Name, nil, "")
			}
			f.Value = fresh.Lookup(f.Name).Value
		default:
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
			return "", fmt.Errorf("unknown flag: --%s", name)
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

func TestInspirationCLI_HelpDocumentsTheChatProtocol(t *testing.T) {
	var out strings.Builder
	inspirationCmd.SetOut(&out)
	t.Cleanup(func() { inspirationCmd.SetOut(nil) })
	if err := inspirationCmd.Help(); err != nil {
		t.Fatalf("help: %v", err)
	}
	for _, want := range []string{
		"multica inspiration search <query> --output json",
		"<!--kb-ctx:{...}-->",
		"```kb-card\n{\"item_key\":\"platform:platform_item_id\"}\n```",
		"```kb-receipt\n{\"operation_id\":\"operation_id from the write response\",\"summary\":[\"confirmed change\"]}\n```",
		"Copy the response's operation_id verbatim as the undo token; never invent one",
		"member's 403",
		"do not claim success or emit a receipt",
		inspirationAccessNote,
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("inspiration help lacks %q:\n%s", want, out.String())
		}
	}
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
		{[]string{"review", "list", "--kind", "concept"}, "/api/inspiration/review?kind=concept"},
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
		{[]string{"category", "create", "--path", "音乐/复调", "--description", "Polyphony"}, http.MethodPost, "/api/inspiration/categories", `{"path":"音乐/复调","description":"Polyphony"}`},
		{[]string{"category", "create", "--path", "音乐/复调"}, http.MethodPost, "/api/inspiration/categories", `{"path":"音乐/复调"}`},
		{[]string{"concept", "create", "--id", "fugue", "--title", "Fugue", "--category", "音乐/复调", "--definition", "D", "--scenario", "a", "--scenario", "b", "--related", "hitstop", "--reason", "useful", "--status", "proposed"},
			http.MethodPost, "/api/inspiration/concepts", `{"concept_id":"fugue","title":"Fugue","category":"音乐/复调","definition":"D","scenarios":["a","b"],"related_concepts":["hitstop"],"reason":"useful","status":"proposed"}`},
		// kb rejects a new page without a concept_id or a definition key.
		{[]string{"concept", "create", "--id", "fugue", "--title", "Fugue", "--category", "音乐"}, http.MethodPost, "/api/inspiration/concepts", `{"concept_id":"fugue","title":"Fugue","category":"音乐","definition":""}`},
		{[]string{"concept", "update", "fugue", "--definition", "D2"}, http.MethodPut, "/api/inspiration/concepts/fugue", `{"definition":"D2"}`},
		{[]string{"concept", "update", "fugue", "--status", "active"}, http.MethodPut, "/api/inspiration/concepts/fugue", `{"status":"active"}`},
		// A scenario is a sentence: its comma is text, not a separator.
		{[]string{"concept", "update", "fugue", "--scenario", "Slow, then fast"}, http.MethodPut, "/api/inspiration/concepts/fugue", `{"scenarios":["Slow, then fast"]}`},
		{[]string{"mount", "fugue", "--item", "douyin:1", "--note", "n", "--start", "1.5", "--end", "9", "--preferred-media", "audio"},
			http.MethodPost, "/api/inspiration/concepts/fugue/mount", `{"item_key":"douyin:1","note":"n","start_seconds":1.5,"end_seconds":9,"preferred_media":"audio"}`},
		{[]string{"mount", "fugue", "--item", "xhs:1", "--note", "n", "--paragraph", "2"},
			http.MethodPost, "/api/inspiration/concepts/fugue/mount", `{"item_key":"xhs:1","note":"n","highlight_paragraph":2}`},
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
		"concept create --title T --category C",
		"concept create --title T --category C --definition D",
		"concept update fugue",
		"concept update fugue --id x",
		"category create",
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

// The table columns follow kb's own envelopes: the rows sit under items,
// concepts, jobs or submissions, and a review entry or a submission carries
// the gallery item under `item`.
func TestInspirationCLI_TableOutput(t *testing.T) {
	for _, tc := range []struct {
		name     string
		args     []string
		answer   string
		want     []string
		notWant  []string
		noOutput bool
	}{
		{"list", []string{"list"},
			`[{"item_key":"douyin:1","content_type":"video","title":"T","category":"C","extra":{"a":1}}]`,
			[]string{"ITEM_KEY", "CONTENT_TYPE", "douyin:1", "video", "T", "C"}, []string{"extra"}, false},
		{"list envelope", []string{"list"},
			`{"total":1,"items":[{"item_key":"douyin:1","content_type":"video","title":"T","category":"C"}]}`,
			[]string{"douyin:1", "T"}, nil, false},
		{"concept list", []string{"concept", "list"},
			`{"concepts":[{"concept_id":"fugue","title":"Fugue","category":"音乐/复调","status":"active"}]}`,
			[]string{"CONCEPT_ID", "fugue", "音乐/复调", "active"}, nil, false},
		{"review list", []string{"review", "list"},
			`{"items":[{"review_id":"item:douyin:1","kind":"unsorted","item":{"item_key":"douyin:1","title":"T"},"candidates":[]},
			           {"review_id":"catprop:1","kind":"newcat","category":"音乐/复调","description":"d","evidence":[]}],"total":2}`,
			[]string{"REVIEW_ID", "KIND", "TITLE", "CATEGORY", "item:douyin:1", "unsorted", "T", "catprop:1", "newcat", "音乐/复调"},
			[]string{"candidates", "description", "evidence"}, false},
		{"my-submissions", []string{"my-submissions"},
			`{"items":[{"record_key":"ingest:douyin:1","state":"ok","item":{"item_key":"douyin:1","title":"T"},"reject_reason":""},
			           {"record_key":"mount:fugue:douyin:2","item_key":"douyin:2","state":"pending","concept_id":"fugue","title":"M"}],"my_pending_count":1}`,
			[]string{"RECORD_KEY", "STATE", "ingest:douyin:1", "ok", "T", "mount:fugue:douyin:2", "pending", "M"},
			[]string{"my_pending_count", "concept_id"}, false},
		{"ingest", []string{"ingest", "--input", "https://example.com/s/1"},
			`{"batch_id":"b1","submissions":[{"item_key":"douyin:1","status":"queued","job_id":"j1"},{"status":"failed","code":"bad_link"}]}`,
			[]string{"ITEM_KEY", "STATUS", "CODE", "douyin:1", "queued", "bad_link"}, []string{"batch_id", "job_id"}, false},
		{"ingest jobs", []string{"ingest", "jobs"},
			`{"jobs":[{"job_id":"j1","batch_id":"b1","item_key":"douyin:1","status":"ok","error_code":null,"created_at":"2026-12-21T00:00:00Z"}]}`,
			[]string{"BATCH_ID", "ITEM_KEY", "STATUS", "ERROR_CODE", "CREATED_AT", "b1", "douyin:1", time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC).Local().Format(time.DateTime)}, []string{"job_id"}, false},
		{"concept get prints the whole page", []string{"concept", "get", "fugue"},
			`{"concept_id":"fugue","title":"Fugue","definition":"D","scenarios":["a"],"samples":[]}`,
			[]string{`"title": "Fugue"`, `"definition": "D"`}, nil, false},
		{"status prints the whole answer", []string{"status"},
			`{"caller":{"role":"member"},"categories":[],"concepts":[],"gallery_total":3,"my_pending_total":0}`,
			[]string{`"gallery_total": 3`}, nil, false},
		{"empty list", []string{"list"}, `{"total":0,"items":[]}`, nil, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			newInspirationCLI(t, okInspiration(tc.answer))
			out, err := runInspiration(t, tc.args...)
			if err != nil {
				t.Fatalf("run: %v", err)
			}
			if tc.noOutput && out != "" {
				t.Fatalf("output = %q, want nothing on stdout", out)
			}
			for _, want := range tc.want {
				if !strings.Contains(out, want) {
					t.Errorf("output lacks %q:\n%s", want, out)
				}
			}
			for _, notWant := range tc.notWant {
				if strings.Contains(out, notWant) {
					t.Errorf("output shows %q, a column the table does not carry:\n%s", notWant, out)
				}
			}
		})
	}
}

// The server's refusal says who has to act; the CLI passes that on rather
// than a generic "forbidden", so an agent can relay it.
func TestInspirationCLI_RefusalKeepsTheServersWords(t *testing.T) {
	for _, args := range [][]string{
		{"review", "list", "--output", "json"},
		{"concept", "update", "fugue", "--definition", "D", "--output", "json"},
	} {
		newInspirationCLI(t, func(inspirationCLICall) (int, string) {
			return http.StatusForbidden, `{"code":"admin_required","message":"reviewing is reserved for workspace admins","caller":{"user_id":"u1","name":"N","role":"member"}}`
		})
		out, err := runInspiration(t, args...)
		if err == nil {
			t.Fatalf("%v succeeded despite the refusal", args)
		}
		if out != "" {
			t.Fatalf("%v printed a success payload after a refusal: %q", args, out)
		}
		if msg := cli.FormatError(err, false); !strings.Contains(msg, "reviewing is reserved for workspace admins") {
			t.Fatalf("error = %q, want the server's message", msg)
		}
		var httpErr *cli.HTTPError
		if !errors.As(err, &httpErr) || httpErr.StatusCode != http.StatusForbidden {
			t.Fatalf("the underlying HTTP error was lost: %v", err)
		}
	}
}

func loadInspirationContract(t *testing.T) map[string]json.RawMessage {
	t.Helper()
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("locate inspiration CLI test source")
	}
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(source), "..", "..", "..", "packages", "core", "api", "__fixtures__", "inspiration-contract.v1.json"))
	if err != nil {
		t.Fatalf("read shared inspiration contract: %v", err)
	}
	var fixture map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse shared inspiration contract: %v", err)
	}
	return fixture
}

// Every golden response goes through the real command (or the shared renderer
// for responses without a CLI command). Expected cell values are read
// from that response, rather than copied into this test.
func TestInspirationCLI_ContractFixtureRendering(t *testing.T) {
	fixture := loadInspirationContract(t)
	used := map[string]bool{}
	take := func(t *testing.T, name string) json.RawMessage {
		t.Helper()
		raw, ok := fixture[name]
		if !ok {
			t.Fatalf("shared inspiration contract lacks %q", name)
		}
		used[name] = true
		return raw
	}
	oldLocal := time.Local
	time.Local = time.FixedZone("contract-test", -7*60*60)
	t.Cleanup(func() { time.Local = oldLocal })

	cases := []struct {
		name   string
		args   []string
		status int
	}{
		{name: "approve", args: []string{"review", "decide", "--id", "item:x", "--action", "approve"}},
		{name: "categories_forbidden", args: []string{"review", "list"}, status: http.StatusForbidden},
		{name: "categories_replace"},
		{name: "category_create", args: []string{"category", "create", "--path", "p"}},
		{name: "category_recreate", args: []string{"category", "create", "--path", "p"}},
		{name: "comments_disabled", args: []string{"item", "p/i"}},
		{name: "comments_empty", args: []string{"item", "p/i"}},
		{name: "comments_failed_snapshot_kept", args: []string{"item", "p/i"}},
		{name: "comments_job_empty"},
		{name: "comments_job_failed"},
		{name: "comments_job_queued"},
		{name: "comments_job_ready"},
		{name: "comments_not_fetched", args: []string{"item", "p/i"}},
		{name: "comments_ready", args: []string{"item", "p/i"}},
		{name: "comments_refresh_202"},
		{name: "comments_refresh_202_failed"},
		{name: "comments_refresh_202_ready"},
		{name: "comments_refresh_busy", args: []string{"item", "p/i"}, status: http.StatusConflict},
		{name: "comments_refresh_invalid", args: []string{"item", "p/i"}, status: http.StatusBadRequest},
		{name: "comments_refresh_pending", args: []string{"item", "p/i"}},
		{name: "concept", args: []string{"concept", "get", "c"}},
		{name: "concept_ai", args: []string{"concept", "get", "negative-space"}},
		{name: "concept_ai_archive", args: []string{"concept", "update", "light-shadow", "--status", "archived"}},
		{name: "concept_ai_hidden", args: []string{"concept", "get", "light-shadow"}, status: http.StatusNotFound},
		{name: "concept_create", args: []string{"concept", "create", "--id", "c", "--title", "t", "--category", "p", "--reason", "r", "--status", "proposed"}},
		{name: "concept_for_mount", args: []string{"concept", "create", "--id", "framing", "--title", "t", "--category", "p"}},
		{name: "concept_proposed_with_ai_sample", args: []string{"concept", "get", "rhythm"}},
		{name: "concepts", args: []string{"concept", "list"}},
		{name: "error_400", args: []string{"ingest", "--input", "x"}, status: http.StatusBadRequest},
		{name: "error_403", args: []string{"review", "list"}, status: http.StatusForbidden},
		{name: "error_404", args: []string{"concept", "get", "missing"}, status: http.StatusNotFound},
		{name: "error_409", args: []string{"category", "create", "--path", "p"}, status: http.StatusConflict},
		{name: "ingest_duplicate", args: []string{"ingest", "--input", "x"}},
		{name: "ingest_failed", args: []string{"ingest", "--input", "x"}},
		{name: "ingest_paused", args: []string{"ingest", "--input", "x"}},
		{name: "ingest_queued", args: []string{"ingest", "--input", "x"}},
		{name: "item_local", args: []string{"item", "p/i"}},
		{name: "item_post", args: []string{"item", "p/i"}},
		{name: "item_video", args: []string{"item", "p/i"}},
		{name: "item_video_slice", args: []string{"item", "p/i"}},
		{name: "items", args: []string{"list"}},
		{name: "items_concept_ai", args: []string{"list"}},
		{name: "items_purpose", args: []string{"list"}},
		{name: "items_purpose_ai", args: []string{"list"}},
		{name: "items_purpose_invalid", args: []string{"list"}, status: http.StatusBadRequest},
		{name: "items_recategorized", args: []string{"list"}},
		{name: "jobs", args: []string{"ingest", "jobs"}},
		{name: "media_comment_thumb_meta"},
		{name: "media_meta"},
		{name: "mount", args: []string{"mount", "c", "--item", "p:i"}},
		{name: "my_submissions", args: []string{"my-submissions"}},
		{name: "purposes_forbidden", args: []string{"review", "list"}, status: http.StatusForbidden},
		{name: "purposes_replace"},
		{name: "review_ai", args: []string{"review", "list"}},
		{name: "review_all", args: []string{"review", "list", "--kind", "all"}},
		{name: "review_concept", args: []string{"review", "list", "--kind", "concept"}},
		{name: "review_mount", args: []string{"review", "list", "--kind", "mount"}},
		{name: "review_newcat", args: []string{"review", "list", "--kind", "newcat"}},
		{name: "review_uncertain", args: []string{"review", "list", "--kind", "uncertain"}},
		{name: "review_unsorted", args: []string{"review", "list", "--kind", "unsorted"}},
		{name: "search_fallback", args: []string{"search", "q"}},
		{name: "status_ai", args: []string{"status"}},
		{name: "status_degraded", args: []string{"status"}},
		{name: "status_member", args: []string{"status"}},
		{name: "status_ok", args: []string{"status"}},
		{name: "undo", args: []string{"undo", "op"}},
		{name: "undo_categories", args: []string{"undo", "op"}},
		{name: "undo_purposes", args: []string{"undo", "op"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := take(t, tc.name)
			if tc.status != 0 {
				newInspirationCLI(t, func(inspirationCLICall) (int, string) { return tc.status, string(raw) })
				out, err := runInspiration(t, tc.args...)
				if err == nil || out != "" {
					t.Fatalf("error response: stdout = %q, error = %v", out, err)
				}
				var body struct {
					Message string `json:"message"`
				}
				if json.Unmarshal(raw, &body) != nil || body.Message == "" || !strings.Contains(cli.FormatError(err, false), body.Message) {
					t.Fatalf("error = %q, want golden message %q", cli.FormatError(err, false), body.Message)
				}
				return
			}

			var out string
			if len(tc.args) == 0 {
				var rendered strings.Builder
				if err := printInspiration(&rendered, raw, "table"); err != nil {
					t.Fatalf("render shared response without a CLI command: %v", err)
				}
				out = rendered.String()
			} else {
				newInspirationCLI(t, okInspiration(string(raw)))
				var err error
				out, err = runInspiration(t, tc.args...)
				if err != nil {
					t.Fatalf("run golden response: %v", err)
				}
			}
			if out == "" {
				t.Fatal("golden response produced no output")
			}

			rows := func(key string) []map[string]any {
				t.Helper()
				var envelope map[string]json.RawMessage
				if json.Unmarshal(raw, &envelope) != nil || len(envelope[key]) == 0 {
					t.Fatalf("golden response lacks %q rows", key)
				}
				var rows []map[string]any
				if json.Unmarshal(envelope[key], &rows) != nil || len(rows) == 0 {
					t.Fatalf("golden %q rows are unreadable or empty", key)
				}
				return rows
			}
			field := func(record map[string]any, key string) any {
				if record == nil {
					return nil
				}
				return record[key]
			}
			first := func(values ...any) any {
				for _, value := range values {
					if value != nil {
						return value
					}
				}
				return nil
			}
			wantText := func(value any) {
				t.Helper()
				if text, ok := value.(string); ok && text != "" && !strings.Contains(out, text) {
					t.Errorf("output lacks golden value %q:\n%s", text, out)
				}
			}

			switch tc.name {
			case "items", "items_recategorized", "items_concept_ai", "items_purpose", "items_purpose_ai", "search_fallback":
				for _, row := range rows("items") {
					wantText(row["item_key"])
					wantText(row["title"])
					wantText(row["category"])
				}
			case "concepts":
				for _, row := range rows("concepts") {
					wantText(row["concept_id"])
					wantText(row["title"])
					wantText(row["category"])
					wantText(row["status"])
				}
			case "jobs":
				for i, row := range rows("jobs") {
					for _, column := range []string{"batch_id", "item_key", "title", "status", "error_code"} {
						if row[column] == nil {
							if got := inspirationCell(inspirationField(row, column)); got != "" {
								t.Errorf("nullable %s rendered as %q", column, got)
							}
						}
						wantText(row[column])
					}
					created, ok := row["created_at"].(string)
					parsed, err := time.Parse(time.RFC3339Nano, created)
					if !ok || err != nil {
						t.Fatalf("golden created_at = %q, %v", created, err)
					}
					want := parsed.Local().Format(time.DateTime)
					if !strings.Contains(out, want) {
						t.Errorf("job time lacks local %q:\n%s", want, out)
					}
					if i == 0 {
						seconds := float64(parsed.Unix()) + float64(parsed.Nanosecond())/float64(time.Second)
						if got := inspirationTimestamp(seconds); got != want {
							t.Errorf("Unix seconds rendered as %q, want %q", got, want)
						}
					}
				}
			case "review_ai", "review_all", "review_concept", "review_mount", "review_newcat", "review_uncertain", "review_unsorted":
				for _, row := range rows("items") {
					item, _ := row["item"].(map[string]any)
					concept, _ := row["concept"].(map[string]any)
					wantText(row["review_id"])
					wantText(row["kind"])
					wantText(first(field(row, "title"), field(item, "title"), field(concept, "title")))
					wantText(field(concept, "title"))
					wantText(first(field(row, "category"), field(item, "category"), field(concept, "category")))
					if tc.name == "review_newcat" {
						lines := strings.Split(strings.TrimSpace(out), "\n")
						titleStart := strings.Index(lines[0], "TITLE")
						categoryStart := strings.Index(lines[0], "CATEGORY")
						cells := []rune(lines[1])
						if titleStart < 0 || categoryStart <= titleStart || categoryStart > len(cells) {
							t.Fatalf("newcat table lacks TITLE column boundaries:\n%s", out)
						}
						if got, want := strings.TrimSpace(string(cells[titleStart:categoryStart])), row["category"]; got != want {
							t.Errorf("TITLE cell = %q, want proposal category %q:\n%s", got, want, out)
						}
					}
				}
			case "my_submissions":
				for _, row := range rows("items") {
					item, _ := row["item"].(map[string]any)
					wantText(row["record_key"])
					wantText(row["state"])
					wantText(first(field(row, "title"), field(item, "title")))
				}
			case "ingest_duplicate", "ingest_failed", "ingest_paused", "ingest_queued":
				for _, row := range rows("submissions") {
					wantText(row["item_key"])
					wantText(row["status"])
					wantText(row["code"])
				}
			case "approve", "categories_replace", "category_create", "category_recreate", "concept_ai_archive", "concept_create",
				"concept_for_mount", "mount", "purposes_replace", "undo", "undo_categories", "undo_purposes":
				var receipt map[string]any
				if err := json.Unmarshal(raw, &receipt); err != nil {
					t.Fatalf("golden receipt is unreadable: %v", err)
				}
				wantText(receipt["operation_id"])
			default:
				if !sameJSON(out, string(raw)) {
					t.Fatalf("detail response changed during rendering:\n%s", out)
				}
			}
		})
	}
	if len(used) != len(fixture) {
		for name := range fixture {
			if !used[name] {
				t.Errorf("golden response %q was not rendered", name)
			}
		}
	}
}
