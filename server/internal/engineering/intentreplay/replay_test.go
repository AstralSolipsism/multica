package intentreplay

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/google/uuid"
)

func TestRejectLateObservation(t *testing.T) {
	old := Identity{Patch: Patch{Head: "same", Base: "before"}, Epoch: 3, Contract: "first"}
	current := old
	current.Patch.Base = "after"
	if !slices.Equal(old.Validity(current), []string{"stale_patch"}) {
		t.Fatal("late base appeared current")
	}
	current.Epoch++
	current.Contract = "second"
	if !slices.Equal(old.Validity(current), []string{"stale_patch", "stale_contract", "wiki_agent_epoch_stale"}) || len(current.Validity(current)) != 0 {
		t.Fatal("late report replaced current evidence")
	}
}

func TestActivationControlRejectsBrokenExamples(t *testing.T) {
	policy := "replay"
	in := Input{Manifest: Manifest{Policy: &policy, Lanes: []string{"implementation"}}}
	in.Scenario.Controls = []byte(`{"positive":{"policy":"replay","trace_id":"yes","values":[0,0,1]},"negative":{"policy":"replay","trace_id":"no","values":[0,0,1]}}`)
	for _, tc := range []struct {
		name     string
		pba, apb int
	}{
		{"looseStep accepts APB 001", 1, 1},
		{"PBA 001 unreachable", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			zero := []int{0}
			evals := []Evaluation{
				{Policy: policy, Trace: "yes", Steps: []Step{{Event: "P", Expected: zero}, {Event: "B", Expected: zero}, {Event: "A", Expected: []int{tc.pba}}}},
				{Policy: policy, Trace: "no", Steps: []Step{{Event: "A", Expected: zero}, {Event: "P", Expected: zero}, {Event: "B", Expected: []int{tc.apb}}}},
			}
			if _, ok := ActivationControl(in, evals); ok {
				t.Fatal("one working control masked the other failure")
			}
		})
	}
}

func TestSpecObservation(t *testing.T) {
	policy := "wait"
	in := Input{Manifest: Manifest{Schema: "intent.v2", Policies: []string{policy}, Policy: &policy, Lanes: []string{"design", "implementation"}}}
	in.Scenario = Scenario{
		Adapter: "br4", Fixture: []byte(`{"initial":[0,0,0,0]}`),
		Defs:   map[string]json.RawMessage{"approve": []byte(`{"kind":"ApproveA","args":[]}`), "finish": []byte(`{"kind":"DoneA","args":[]}`)},
		Traces: []Trace{{"pair", []string{"approve", "finish"}}},
	}
	key := Collection(Patch{}, in.Manifest, "test")
	if key == "" {
		t.Fatal("missing projection")
	}
	in.Policy = new("alternative")
	if key != Collection(Patch{}, in.Manifest, "test") {
		t.Fatal("policy entered collection")
	}
	in.Policy = &policy
	readings := Readings{Versions: map[string]Versions{"pair": {"old", "new"}}, Observations: []Observation{{"pair", 1, "old"}, {"pair", 2, "new"}}}
	ev := Evaluation{Policy: policy, Trace: "pair", Steps: []Step{{Step: 1, Event: "approve", Expected: []int{0, 1}}, {Step: 2, Event: "finish", Expected: []int{0, 1}}}}
	check := func(design, implementation string) {
		t.Helper()
		got := Compare(in, []Evaluation{ev}, readings, true)
		if len(got) != 2 || got[0].Status != design || got[1].Status != implementation {
			t.Fatal(got)
		}
	}
	check("in_scope_pass", "unverified")
	ev.Accepted = new(false)
	check("in_scope_pass", "mismatch")
	ev.Accepted = new(true)
	check("in_scope_pass", "in_scope_pass")
	got := Compare(in, []Evaluation{ev}, Readings{Failure: "archive_unavailable"}, true)
	if len(got) != 2 || got[0].Status != "in_scope_pass" || got[1].Status != "unverified" || got[1].Reason != "archive_unavailable" {
		t.Fatal(got)
	}
	ev.Steps[1].Expected = []int{}
	check("unverified", "unverified")
	in.Scenario.Adapter = ""
	if Collection(Patch{}, in.Manifest, "test") != "" {
		t.Fatal("unknown adapter fell back to activation")
	}
}

func TestSocketPath(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	path := filepath.Join(dir, "v")
	t.Setenv(SocketEnv, path)
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := SocketPath(); err == nil {
		t.Fatal("accepted shared directory")
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if got, err := SocketPath(); err != nil || got != path {
		t.Fatal(got, err)
	}
	t.Setenv(SocketEnv, "v")
	if _, err := SocketPath(); err == nil {
		t.Fatal("accepted relative socket")
	}
}

func TestVerifierRejectsInvalidAttempts(t *testing.T) {
	v := Verifier()
	post := func(path string, body []byte) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		v.ServeHTTP(w, httptest.NewRequest("POST", path, bytes.NewReader(body)))
		return w
	}
	var rt Runtime
	if err := json.Unmarshal(post("/runtime", nil).Body.Bytes(), &rt); err != nil {
		t.Fatal(err)
	}
	stale := rt
	stale.ID = uuid.NewString()
	id := uuid.NewString()
	for _, tc := range []struct {
		attempt            Attempt
		workspace, project string
		status             int
	}{
		{Attempt{stale, "token"}, id, id, 409},
		{Attempt{rt, ""}, id, id, 409},
		{Attempt{rt, "token"}, "../escape", id, 400},
		{Attempt{rt, "token"}, id, "../escape", 400},
	} {
		input, _ := json.Marshal(collectionRequest{Workspace: tc.workspace, Project: tc.project})
		body, err := json.Marshal(invocation{tc.attempt, input})
		if err != nil {
			t.Fatal(err)
		}
		if w := post("/collect", body); w.Code != tc.status {
			t.Fatalf("%s returned %d, want %d", body, w.Code, tc.status)
		}
	}
}
