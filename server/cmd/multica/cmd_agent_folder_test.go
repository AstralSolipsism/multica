package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

const (
	folderEngineering = "a1111111-1111-4111-8111-111111111111"
	folderReview      = "b2222222-2222-4222-8222-222222222222"
	folderOther       = "c3333333-3333-4333-8333-333333333333"
	folderReview2     = "d4444444-4444-4444-8444-444444444444"
	squadDesign       = "e5555555-5555-4555-8555-555555555555"
	squadReviewers    = "f6666666-6666-4666-8666-666666666666"
	agentAlpha        = "10000000-0000-4000-8a01-000000000001"
	agentBeta         = "10000000-0000-4000-8a02-000000000002"
	agentGamma        = "10000000-0000-4000-8a03-000000000003"
	agentDelta        = "10000000-0000-4000-8a04-000000000004"
	agentAlphaPrefix  = "10000000-0000-4000-8a01"
	agentReview       = "10000000-0000-4000-8a05-000000000005"
	squadOtherDesign  = "e5666666-6666-4666-8666-666666666666"
)

// alpha sits in Engineering/Review and in Game design; beta only in Game design;
// delta is archived inside Other; gamma has neither a squad nor a placement.
// An agent placed in Engineering and two folders share the name Review.
func agentFolderTreeFixture() map[string]any {
	folder := func(id, name string, parent any) any {
		return map[string]any{"id": id, "name": name, "parent_id": parent}
	}
	return map[string]any{
		"folders":    []any{folder(folderEngineering, "Engineering", nil), folder(folderReview, "Review", folderEngineering), folder(folderOther, "Other", nil), folder(folderReview2, "Review", folderOther)},
		"placements": []any{map[string]any{"agent_id": agentAlpha, "folder_id": folderReview}, map[string]any{"agent_id": agentDelta, "folder_id": folderOther}, map[string]any{"agent_id": agentReview, "folder_id": folderEngineering}},
		"squads": []any{
			map[string]any{"squad_id": squadDesign, "name": "Game design", "parent_id": folderEngineering, "agent_ids": []any{agentBeta, agentAlpha}},
			map[string]any{"squad_id": squadReviewers, "name": "Reviewers", "parent_id": nil, "agent_ids": []any{}},
		},
	}
}

func agentFolderAgentsFixture() []map[string]any {
	agent := func(id, name, archived any) map[string]any {
		return map[string]any{"id": id, "name": name, "archived_at": archived, "instructions": "not part of the tree"}
	}
	return []map[string]any{agent(agentGamma, "gamma", nil), agent(agentAlpha, "alpha", nil), agent(agentBeta, "beta", nil), agent(agentDelta, "delta", "2026-11-01T00:00:00Z"), agent(agentReview, "Review", nil)}
}

// serveAgentFolder answers both reads with the fixtures and routes every other
// request to write.
func serveAgentFolder(t *testing.T, write func(http.ResponseWriter, *http.Request, map[string]any)) func() []folderTestRequest {
	t.Helper()
	return serveSkillFolder(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		var result any
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/agent-folders":
			result = agentFolderTreeFixture()
		case r.Method == http.MethodGet && r.URL.Path == "/api/agents":
			if r.URL.Query().Get("include_archived") != "true" {
				t.Error("archived placements and members must still resolve to names")
			}
			result = agentFolderAgentsFixture()
		default:
			write(w, r, body)
			return
		}
		_ = json.NewEncoder(w).Encode(result)
	})
}

func executeAgentFolder(t *testing.T, args ...string) (string, string, error) {
	t.Helper()
	root := &cobra.Command{Use: "multica", SilenceUsage: true, SilenceErrors: true}
	for _, name := range []string{"server-url", "workspace-id", "profile"} {
		root.PersistentFlags().String(name, "", "")
	}
	agent := &cobra.Command{Use: "agent"}
	agent.AddCommand(newAgentFolderCmd())
	root.AddCommand(agent)
	var out, stderr bytes.Buffer
	root.SetOut(&out)
	root.SetErr(&stderr)
	root.SetArgs(append([]string{"agent", "folder"}, args...))
	err := root.Execute()
	return out.String(), stderr.String(), err
}

func writesAmong(requests []folderTestRequest) []folderTestRequest {
	writes := []folderTestRequest{}
	for _, r := range requests {
		if r.method != http.MethodGet {
			writes = append(writes, r)
		}
	}
	return writes
}

func TestAgentFolderRegistration(t *testing.T) {
	for _, action := range []string{"tree", "create", "update", "delete", "move", "move-squad"} {
		if cmd, _, err := rootCmd.Find([]string{"agent", "folder", action}); err != nil || cmd.Name() != action {
			t.Fatalf("agent folder %s not registered: %v", action, err)
		}
	}
}

func TestAgentFolderWrites(t *testing.T) {
	for _, tc := range []struct {
		name, method, path string
		args               []string
		body               map[string]any
		writes             int
	}{
		{"create root", http.MethodPost, "/api/agent-folders", []string{"create", "--name", "New"}, map[string]any{"name": "New"}, 1},
		{"create child", http.MethodPost, "/api/agent-folders", []string{"create", "--name", "New", "--parent", "Engineering/Review"}, map[string]any{"name": "New", "parent_id": folderReview}, 1},
		{"rename", http.MethodPatch, "/api/agent-folders/" + folderReview, []string{"update", folderReview, "--name", "New"}, map[string]any{"name": "New"}, 1},
		{"rename and move", http.MethodPatch, "/api/agent-folders/" + folderReview, []string{"update", "Engineering/Review", "--name", "New", "--parent", "Other"}, map[string]any{"name": "New", "parent_id": folderOther}, 1},
		{"move to root", http.MethodPatch, "/api/agent-folders/" + folderReview, []string{"update", folderReview, "--root"}, map[string]any{"parent_id": ""}, 1},
		{"false root keeps parent", http.MethodPatch, "/api/agent-folders/" + folderReview, []string{"update", folderReview, "--name", "New", "--root=false"}, map[string]any{"name": "New"}, 1},
		{"delete", http.MethodDelete, "/api/agent-folders/" + folderReview, []string{"delete", "Engineering/Review"}, nil, 1},
		{"move agents", http.MethodPut, "/api/agent-placements/" + agentGamma, []string{"move", "alpha", agentGamma, "--folder", "Engineering"}, map[string]any{"folder_id": folderEngineering}, 2},
		{"move by prefix to root", http.MethodPut, "/api/agent-placements/" + agentAlpha, []string{"move", agentAlphaPrefix, "--root"}, map[string]any{"folder_id": ""}, 1},
		{"move squads", http.MethodPut, "/api/agent-squad-placements/" + squadDesign, []string{"move-squad", "Game design", "--folder", "Other/Review"}, map[string]any{"folder_id": folderReview2}, 1},
		{"move squads to root", http.MethodPut, "/api/agent-squad-placements/" + squadDesign, []string{"move-squad", squadDesign, "--root"}, map[string]any{"folder_id": ""}, 1},
	} {
		for _, output := range []string{"json", "table"} {
			t.Run(tc.name+output, func(t *testing.T) {
				calls := serveAgentFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
					var result any = map[string]any{"updated": true}
					switch r.Method {
					case http.MethodPost, http.MethodPatch:
						result = agentFolderTreeFixture()["folders"].([]any)[0]
					case http.MethodDelete:
						result = map[string]any{"deleted": true}
					}
					_ = json.NewEncoder(w).Encode(result)
				})
				out, _, err := executeAgentFolder(t, append(tc.args, "--output", output)...)
				if err != nil {
					t.Fatal(err)
				}
				requests := calls()
				writes := writesAmong(requests)
				if len(writes) != tc.writes || requests[len(requests)-1].method != tc.method || requests[len(requests)-1].path != tc.path || !reflect.DeepEqual(requests[len(requests)-1].body, tc.body) {
					t.Fatalf("request: %+v want %s %s %+v", requests, tc.method, tc.path, tc.body)
				}
				if output == "table" {
					if !strings.Contains(out, "VALUE") {
						t.Fatal(out)
					}
					return
				}
				var result map[string]any
				if json.Unmarshal([]byte(out), &result) != nil {
					t.Fatalf("bad JSON: %s", out)
				}
				switch tc.name {
				case "move agents":
					if result["agent_ids"] == nil || !reflect.DeepEqual(result["agent_ids"], []any{agentAlpha, agentGamma}) {
						t.Fatal(out)
					}
				case "move by prefix to root":
					if result["folder_id"] != nil || result["updated"] != true {
						t.Fatal(out)
					}
				case "move squads":
					if !reflect.DeepEqual(result["squad_ids"], []any{squadDesign}) {
						t.Fatal(out)
					}
				}
			})
		}
	}
}

func TestAgentFolderTree(t *testing.T) {
	calls := serveAgentFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		t.Errorf("tree wrote %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	})
	out, _, err := executeAgentFolder(t, "tree")
	if err != nil {
		t.Fatal(err)
	}
	short := func(id string) string { return displayID(id, false) }
	for _, want := range []string{
		"Engineering (" + short(folderEngineering) + ") [folder]\n  Review (" + short(folderReview) + ") [folder]\n    alpha (" + short(agentAlpha) + ")\n",
		"  Game design (" + short(squadDesign) + ") [squad]\n    alpha (" + short(agentAlpha) + ")\n",
		// The agent named Review follows at the same indent as the Review
		// subfolder; only the subfolder is a placement destination.
		"    beta (" + short(agentBeta) + ")\n  Review (" + short(agentReview) + ")\n",
		"Other (" + short(folderOther) + ") [folder]\n  Review (" + short(folderReview2) + ") [folder]\n  delta (" + short(agentDelta) + ") [archived]\n",
		"Reviewers (" + short(squadReviewers) + ") [squad]\nRoot agents: 1\n  gamma (" + short(agentGamma) + ")\n",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("tree missing %q:\n%s", want, out)
		}
	}
	out, _, err = executeAgentFolder(t, "tree", "--full-id")
	if err != nil || !strings.Contains(out, "Engineering ("+folderEngineering+") [folder]") {
		t.Fatalf("%s %v", out, err)
	}
	out, _, err = executeAgentFolder(t, "tree", "--output", "json")
	if err != nil {
		t.Fatal(err)
	}
	var tree map[string]any
	if json.Unmarshal([]byte(out), &tree) != nil {
		t.Fatal(out)
	}
	if !reflect.DeepEqual(tree["root_agent_ids"], []any{agentGamma}) || len(tree["folders"].([]any)) != 4 || len(tree["squads"].([]any)) != 2 || len(tree["placements"].([]any)) != 3 {
		t.Fatal(out)
	}
	agents := tree["agents"].([]any)
	if len(agents) != 5 {
		t.Fatal(out)
	}
	for _, v := range agents {
		if a := v.(map[string]any); len(a) != 3 || a["name"] == "" {
			t.Fatalf("agents must be id/name/archived_at only: %s", out)
		}
	}
	for _, r := range calls() {
		if r.method != http.MethodGet || r.workspace != migrationTargetWS {
			t.Fatalf("unexpected request: %+v", r)
		}
	}
}

func TestAgentFolderPreflightRefusesWithoutWriting(t *testing.T) {
	for _, tc := range []struct {
		args    []string
		failure string
	}{
		{[]string{"move", "nobody", "--folder", "Engineering"}, "no agent found named"},
		{[]string{"move", folderEngineering, "--folder", "Engineering"}, "no agent found with ID"},
		{[]string{"move", "alpha", "--folder", "Review"}, "ambiguous folder name"},
		{[]string{"move", "alpha", "--folder", squadDesign}, "no folder found with ID"},
		{[]string{"move-squad", "alpha", "--root"}, "no squad found named"},
		{[]string{"move-squad", "Reviewers", "--folder", "Engineering/Review/Deep"}, "no folder found named"},
		{[]string{"update", "Review", "--name", "X"}, "ambiguous folder name"},
		{[]string{"create", "--name", "X", "--parent", squadReviewers}, "no folder found with ID"},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			calls := serveAgentFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
				t.Errorf("a refused preflight wrote %s %s", r.Method, r.URL.Path)
				w.WriteHeader(http.StatusNotFound)
			})
			_, _, err := executeAgentFolder(t, tc.args...)
			if err == nil || !strings.Contains(err.Error(), tc.failure) {
				t.Fatalf("err=%v want %q", err, tc.failure)
			}
			// Only a folder resolves by path, so only a folder is hinted to it.
			if tc.failure == "ambiguous folder name" && (!strings.Contains(err.Error(), "Engineering/Review") || !strings.Contains(err.Error(), "Other/Review") || !strings.Contains(err.Error(), "Use the full path or ID (tree --full-id)")) {
				t.Fatalf("ambiguity must list the paths and the full-ID command: %v", err)
			}
			if writes := writesAmong(calls()); len(writes) != 0 {
				t.Fatalf("refused preflight wrote: %+v", writes)
			}
		})
	}
}

func TestAgentFolderAmbiguousAgentName(t *testing.T) {
	calls := serveSkillFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch r.URL.Path {
		case "/api/agent-folders":
			_ = json.NewEncoder(w).Encode(agentFolderTreeFixture())
		case "/api/agents":
			agents := append(agentFolderAgentsFixture(), map[string]any{"id": agentGamma, "name": "alpha"})
			_ = json.NewEncoder(w).Encode(agents)
		default:
			t.Errorf("an ambiguous agent wrote %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	})
	_, _, err := executeAgentFolder(t, "move", "alpha", "--root")
	if err == nil || !strings.Contains(err.Error(), "ambiguous agent name") || !strings.Contains(err.Error(), agentAlpha) || !strings.Contains(err.Error(), agentGamma) {
		t.Fatalf("ambiguity must list both IDs: %v", err)
	}
	if !strings.Contains(err.Error(), "Use the full UUID or a longer UUID prefix (tree --full-id)") || strings.Contains(err.Error(), "path") {
		t.Fatalf("an agent has no path, so the hint must offer only what it resolves by: %v", err)
	}
	if writes := writesAmong(calls()); len(writes) != 0 {
		t.Fatalf("an ambiguous agent wrote: %+v", writes)
	}
}

func TestAgentFolderAmbiguousSquadNameResolvesByID(t *testing.T) {
	tree := agentFolderTreeFixture()
	// A second squad named Game design, placed under Other, makes the name ambiguous.
	twin := map[string]any{}
	for key, value := range tree["squads"].([]any)[0].(map[string]any) {
		twin[key] = value
	}
	twin["squad_id"], twin["parent_id"] = squadOtherDesign, folderOther
	tree["squads"] = append(tree["squads"].([]any), twin)
	reply := func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/agent-folders" {
			_ = json.NewEncoder(w).Encode(tree)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"updated": true})
	}
	calls := serveSkillFolder(t, reply)
	_, _, err := executeAgentFolder(t, "move-squad", "Game design", "--root")
	if err == nil || !strings.Contains(err.Error(), "ambiguous squad name") || !strings.Contains(err.Error(), squadDesign) || !strings.Contains(err.Error(), squadOtherDesign) {
		t.Fatalf("ambiguity must list both IDs: %v", err)
	}
	if !strings.Contains(err.Error(), "Use the full UUID or a longer UUID prefix (tree --full-id)") || strings.Contains(err.Error(), "path") {
		t.Fatalf("a squad has no path, so the hint must offer only what it resolves by: %v", err)
	}
	if writes := writesAmong(calls()); len(writes) != 0 {
		t.Fatalf("an ambiguous squad wrote: %+v", writes)
	}
	// Both forms the hint names move the squad the hint listed.
	for _, ref := range []string{"e5555555", squadDesign} {
		calls = serveSkillFolder(t, reply)
		out, _, err := executeAgentFolder(t, "move-squad", ref, "--root")
		requests := calls()
		if err != nil || len(requests) != 2 || requests[1].method != http.MethodPut || requests[1].path != "/api/agent-squad-placements/"+squadDesign {
			t.Fatalf("%s: %v %+v", out, err, requests)
		}
	}
}

func TestAgentFolderReadErrorPassThrough(t *testing.T) {
	// tree fails on either read; a move reads both before its first write.
	for _, path := range []string{"/api/agent-folders", "/api/agents"} {
		for _, tc := range []struct {
			status  int
			failure map[string]any
		}{
			{http.StatusForbidden, map[string]any{"code": "forbidden", "error": "workspace membership required", "retryable": false}},
			{http.StatusInternalServerError, map[string]any{"code": "operation_failed", "error": "tree unavailable", "retryable": true}},
			// Upstream routes answer some failures with the message alone.
			{http.StatusInternalServerError, map[string]any{"error": "failed to list agents"}},
		} {
			for _, args := range [][]string{{"tree", "--output", "json"}, {"tree", "--output", "table"}, {"move", "alpha", "--folder", "Engineering"}} {
				t.Run(fmt.Sprintf("%s %d %s %s", path, tc.status, tc.failure["error"], strings.Join(args, " ")), func(t *testing.T) {
					calls := serveSkillFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
						switch {
						case r.Method == http.MethodGet && r.URL.Path == "/api/agent-folders" && path != "/api/agent-folders":
							_ = json.NewEncoder(w).Encode(agentFolderTreeFixture())
						case r.Method == http.MethodGet && r.URL.Path == path:
							w.WriteHeader(tc.status)
							_ = json.NewEncoder(w).Encode(tc.failure)
						default:
							t.Errorf("a failed read must stop the command, got %s %s", r.Method, r.URL.Path)
							w.WriteHeader(http.StatusNotFound)
						}
					})
					out, _, err := executeAgentFolder(t, args...)
					if err == nil {
						t.Fatal("a failed read must exit nonzero")
					}
					assertSkillPackageJSON(t, out, tc.failure)
					if writes := writesAmong(calls()); len(writes) != 0 {
						t.Fatalf("a failed read wrote: %+v", writes)
					}
				})
			}
		}
	}
}

func TestAgentFolderMovePartialFailure(t *testing.T) {
	for _, mode := range []string{"403", "500", "malformed", "disconnect", "deduplicate"} {
		t.Run(mode, func(t *testing.T) {
			// calls is assigned below; the handler counts the writes recorded so far.
			var calls func() []folderTestRequest
			calls = serveAgentFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
				writes := len(writesAmong(calls()))
				result := map[string]any{"updated": true}
				if writes == 2 && mode != "deduplicate" {
					switch mode {
					case "disconnect":
						conn, _, err := w.(http.Hijacker).Hijack()
						if err != nil {
							t.Error(err)
							return
						}
						conn.Close()
						return
					case "malformed":
						result = map[string]any{}
					default:
						status := 0
						fmt.Sscan(mode, &status)
						w.WriteHeader(status)
						result = map[string]any{"code": "forbidden", "error": "only the agent owner or a workspace admin can move it", "retryable": false}
					}
				}
				_ = json.NewEncoder(w).Encode(result)
			})
			args := []string{"move", "alpha", "beta", "gamma", "--folder", "Engineering"}
			if mode == "deduplicate" {
				args = []string{"move", "alpha", agentAlpha, strings.ToUpper(agentAlpha), "beta", "--root"}
			}
			if mode == "403" {
				// The partial report is JSON even when a table was requested.
				args = append(args, "--output", "table")
			}
			out, _, err := executeAgentFolder(t, args...)
			writes := writesAmong(calls())
			var result map[string]any
			if json.Unmarshal([]byte(out), &result) != nil || len(writes) != 2 {
				t.Fatalf("report %s writes=%+v err=%v", out, writes, err)
			}
			if mode == "deduplicate" {
				if err != nil || result["updated"] != true || result["folder_id"] != nil || !reflect.DeepEqual(result["agent_ids"], []any{agentAlpha, agentBeta}) {
					t.Fatalf("%v %s", err, out)
				}
				return
			}
			failed := nestedMap(result, "failed")
			if err == nil || result["updated"] != false || result["folder_id"] != folderEngineering || !reflect.DeepEqual(result["agent_ids"], []any{agentAlpha}) || failed["agent_id"] != agentBeta || failed["error"] == "" {
				t.Fatalf("%v %s", err, out)
			}
			if mode == "403" || mode == "500" {
				status := float64(500)
				if mode == "403" {
					status = 403
				}
				if failed["status"] != status || nestedMap(failed, "response")["code"] != "forbidden" {
					t.Fatalf("server error not passed through: %s", out)
				}
			}
		})
	}
}

func TestAgentFolderWriteErrorPassThrough(t *testing.T) {
	failure := map[string]any{"code": "folder_cycle", "error": "folder move would create a cycle", "retryable": false}
	for _, output := range []string{"json", "table"} {
		t.Run(output, func(t *testing.T) {
			calls := serveAgentFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(failure)
			})
			out, _, err := executeAgentFolder(t, "update", "Engineering", "--parent", "Engineering/Review", "--output", output)
			if err == nil {
				t.Fatal("a refused write must exit nonzero")
			}
			assertSkillPackageJSON(t, out, failure)
			if requests := calls(); len(requests) != 2 {
				t.Fatalf("a failed write must not retry: %+v", requests)
			}
		})
	}
}

func TestAgentFolderRejectsFlags(t *testing.T) {
	calls := serveAgentFolder(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		t.Errorf("invalid flags wrote %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	})
	for _, args := range [][]string{
		{"create"}, {"create", "extra", "--name", "X"}, {"tree", "x"}, {"delete"}, {"delete", "a", "b"},
		{"update", "Engineering"}, {"update", "Engineering", "--root=false"}, {"update", "Engineering", "--name", "X", "--parent", "Other", "--root"},
		{"move", "alpha"}, {"move", "alpha", "--root=false"}, {"move", "alpha", "--root", "--folder", "Engineering"}, {"move", "--root"},
		{"move-squad", "Reviewers"}, {"move-squad", "Reviewers", "--root=false"},
		{"tree", "--output", "yaml"}, {"create", "--name", "New", "--output", "yaml"},
	} {
		if _, _, err := executeAgentFolder(t, args...); err == nil {
			t.Errorf("accepted %v", args)
		}
	}
	if len(calls()) != 0 {
		t.Fatalf("invalid flags made requests: %+v", calls())
	}
}
