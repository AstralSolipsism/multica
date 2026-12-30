package intentreplay

import (
	"archive/tar"
	"bytes"
	"context"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/engineering/intentmodel"
)

//go:embed adapter_test.go.txt
var overlay []byte

type fixture struct {
	Basis   string   `json:"basis"`
	Target  string   `json:"target"`
	Changes []string `json:"changes"`
	Initial struct {
		Approved  *bool    `json:"approved"`
		Done      []string `json:"done"`
		Effective *int     `json:"effective"`
	} `json:"initial"`
}
type scope struct {
	Kind   string   `json:"kind"`
	Issues []string `json:"issue_ids"`
}
type operation struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Issue string `json:"issue,omitempty"`
	Scope *scope `json:"applies_to_scope,omitempty"`
	Rule  string `json:"activation_rule,omitempty"`
}
type sequence struct {
	Fixture fixture     `json:"fixture"`
	Trace   string      `json:"trace_id"`
	Events  []operation `json:"events"`
}

func strict(raw []byte, v any) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return d.Decode(v) == nil && d.Decode(new(any)) == io.EOF
}

func hasAdapter(m Manifest) bool {
	return m.Schema == intentmodel.V1 || m.Schema == intentmodel.V2 && m.Scenario.Adapter == "br4"
}

// Project only the typed operations supported by the BR-4 fixture.
func project(m Manifest) ([]sequence, error) {
	s := m.Scenario
	if !hasAdapter(m) {
		return nil, errors.New("unsupported schema or adapter")
	}
	if m.Schema == intentmodel.V2 {
		return projectActivation(s)
	}

	var f fixture
	bad := errors.New("unsupported fixture or incomplete event coverage")
	if !strict(s.Fixture, &f) || f.Basis == "" || f.Target == "" || f.Target == f.Basis || f.Initial.Approved == nil || *f.Initial.Approved || f.Initial.Effective == nil || *f.Initial.Effective != 0 || f.Initial.Done == nil || len(f.Initial.Done) != 0 || len(f.Changes) != 2 || !slices.Contains(f.Changes, "A") || !slices.Contains(f.Changes, "B") || len(s.Traces) != 6 || len(s.Defs) != 3 {
		return nil, bad
	}
	ids, orders := map[string]bool{}, map[string]bool{}
	var out []sequence
	for _, trace := range s.Traces {
		order := strings.Join(trace.Events, "")
		if trace.ID == "" || ids[trace.ID] || len(trace.Events) != 3 || orders[order] {
			return nil, bad
		}
		ids[trace.ID], orders[order] = true, true
		seq := sequence{Fixture: f, Trace: trace.ID}
		used := map[string]bool{}
		for _, id := range trace.Events {
			var op operation
			if used[id] || !strict(s.Defs[id], &op) || op.ID != "" && op.ID != id {
				return nil, bad
			}
			op.ID = id
			used[id] = true
			switch id {
			case "A", "B":
				if op.Kind != "done" || op.Issue != id || op.Scope != nil || op.Rule != "" {
					return nil, bad
				}
			case "P":
				if op.Kind != "approve" || op.Issue != "" || op.Rule != "on_bound_issues_done" || op.Scope == nil || op.Scope.Kind != "bound_issues" || !slices.Equal(op.Scope.Issues, []string{"A"}) {
					return nil, bad
				}
			default:
				return nil, bad
			}
			seq.Events = append(seq.Events, op)
		}
		out = append(out, seq)
	}
	return out, nil
}

// The BR-4 overlay starts with neither approval nor completed issues and
// the original version effective. Only the projected operations leave here.
func projectActivation(s Scenario) ([]sequence, error) {
	bad := errors.New("unsupported activation projection")
	var f struct{ Initial []int }
	if json.Unmarshal(s.Fixture, &f) != nil || !slices.Equal(f.Initial, []int{0, 0, 0, 0}) {
		return nil, bad
	}
	initial := fixture{Basis: "old", Target: "new", Changes: []string{"A", "B"}}
	initial.Initial.Approved = new(bool)
	initial.Initial.Done = []string{}
	initial.Initial.Effective = new(int)
	var out []sequence
	for _, trace := range s.Traces {
		seq := sequence{Trace: trace.ID, Fixture: initial}
		for _, id := range trace.Events {
			var op struct {
				Kind string
				Args []int
			}
			if !strict(s.Defs[id], &op) || len(op.Args) != 0 {
				return nil, bad
			}
			event := operation{ID: id, Kind: "done"}
			switch op.Kind {
			case "ApproveA":
				event.Kind, event.Rule = "approve", "on_bound_issues_done"
				event.Scope = &scope{"bound_issues", []string{"A"}}
			case "DoneA":
				event.Issue = "A"
			case "DoneB":
				event.Issue = "B"
			default:
				return nil, bad
			}
			seq.Events = append(seq.Events, event)
		}
		out = append(out, seq)
	}
	return out, nil
}

func environment() string {
	return Hash([]string{os.Getenv("MULTICA_INTENT_IMAGE"), Digest(overlay), Digest([]byte(runScript)), toolchain([]string{"git", "podman"})})
}

func Collection(p Patch, m Manifest, environment string) string {
	seq, err := project(m)
	if err != nil {
		return ""
	}
	return Hash([]any{p, m.Schema, seq, m.Scenario.Adapter, environment})
}

// The offline image provides Go, the pinned module cache, PostgreSQL binaries
// and coreutils. The only writable filesystem for product code is disposable.
const runScript = `
set -eu
now() { date +%s%3N; }
start=$(now)
cd /tmp
tar -xf /input/source.tar
cd server
export HOME=/tmp GOCACHE=/tmp/cache GOPROXY=off GOTOOLCHAIN=local GOWORK=off
export DATABASE_URL='postgres:///postgres?host=/tmp&user=fixture'
export INTENT_INPUT=/input/events.json INTENT_OUTPUT=/tmp/observations.json
initdb -D /tmp/pg -U fixture -A trust >/dev/null
pg_ctl -D /tmp/pg -o "-k /tmp -c listen_addresses='' -c unix_socket_permissions=0700" -l /tmp/pg.log -w start >/dev/null
ready=$(now)
go build -o /tmp/migrate ./cmd/migrate
go test -c -vet=off -overlay=/input/overlay.json -o /tmp/replay ./internal/handler
built=$(now)
/tmp/migrate up >/dev/null
migrated=$(now)
(cd internal/handler && /tmp/replay -test.run TestIntentObservation) >/dev/null
observed=$(now)
pg_ctl -D /tmp/pg -m fast -w stop >/dev/null
printf '{"used":{"db_runs":1'
if [ -r /sys/fs/cgroup/cpu.stat ] && read key cpu rest < /sys/fs/cgroup/cpu.stat && [ "$key" = usage_usec ]; then
  printf ',"cpu_ms":%d' "$(((cpu+999)/1000))"
fi
if [ -r /sys/fs/cgroup/memory.peak ] && read peak < /sys/fs/cgroup/memory.peak; then
  printf ',"memory_mib":%d' "$(((peak+1048575)/1048576))"
fi
printf '},"timings":{"startup_ms":%d,"build_ms":%d,"migration_ms":%d,"replay_ms":%d,"cleanup_ms":%d},"readings":' "$((ready-start))" "$((built-ready))" "$((migrated-built))" "$((observed-migrated))" "$(($(now)-observed))"
cat /tmp/observations.json
printf '}'
`

// Prepare writes the same input projection for the sandbox and trusted integration tests.
func Prepare(dir, root, mount string, m Manifest) error {
	seq, err := project(m)
	if err != nil {
		return err
	}
	return prepare(dir, root, mount, seq)
}

func prepare(dir, root, mount string, seq []sequence) error {
	data, err := json.Marshal(seq)
	if err != nil {
		return err
	}
	mapping, err := json.Marshal(map[string]any{"Replace": map[string]string{filepath.Join(root, "internal/handler/intent_observation_test.go"): filepath.Join(mount, "fixture.go")}})
	if err != nil {
		return err
	}
	for name, raw := range map[string][]byte{"fixture.go": overlay, "overlay.json": mapping, "events.json": data} {
		if err = os.WriteFile(filepath.Join(dir, name), raw, 0644); err != nil {
			return err
		}
	}
	return nil
}

// A bounded structured result, separate from build/test logs.
type output struct{ buffer bytes.Buffer }

func (o *output) Write(b []byte) (int, error) {
	if o.buffer.Len()+len(b) > 65536 {
		return 0, errors.New("oversized fixture output")
	}
	return o.buffer.Write(b)
}

type Capture struct {
	Failure  string           `json:"failure,omitempty"`
	Commit   string           `json:"commit_sha"`
	Readings Readings         `json:"readings"`
	Used     Resources        `json:"used"`
	Timings  map[string]int64 `json:"timings"`
}

func collect(ctx context.Context, req collectionRequest, limit Resources) (Capture, error) {
	p := req.Patch
	var result Capture

	image, store := os.Getenv("MULTICA_INTENT_IMAGE"), os.Getenv("MULTICA_INTENT_MIRRORS")
	_, digest, _ := strings.Cut(image, "@sha256:")
	_, shaErr := hex.DecodeString(p.Commit)
	_, imageErr := hex.DecodeString(digest)
	if !filepath.IsAbs(store) || strings.HasPrefix(image, "-") || len(digest) != 64 || imageErr != nil || len(p.Commit) != 40 || shaErr != nil || p.Repository == "" || limit.DB < 1 || limit.CPU < 1 || limit.Memory < 1 || limit.Wall < 1 {
		return Capture{Failure: "isolated_replay_unavailable"}, nil
	}
	dir, err := os.MkdirTemp("", "intent-")
	if err != nil {
		return result, err
	}
	defer os.RemoveAll(dir)
	if err = prepare(dir, "/tmp/server", "/input", req.Sequences); err != nil {
		return result, err
	}
	// Each project mirror is provisioned out of band. No URLs, Git credentials
	// or checkout paths are taken from a task or sent to the container.
	repo := filepath.Join(store, req.Workspace, req.Project, Digest([]byte(p.Repository)))
	git := exec.CommandContext(ctx, "git", "--git-dir="+repo, "archive", "--format=tar", "--output="+filepath.Join(dir, "source.tar"), p.Commit, "server")
	git.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_NO_REPLACE_OBJECTS=1", "GIT_NO_LAZY_FETCH=1"}
	if err = git.Run(); err != nil {
		return Capture{Failure: "archive_unavailable"}, nil
	}
	// Git records the resolved commit in the global PAX header. A tree
	// or tag object supplied instead of the pinned commit must not attest.
	archive, err := os.Open(filepath.Join(dir, "source.tar"))
	if err != nil {
		return result, err
	}
	header, err := tar.NewReader(archive).Next()
	archive.Close()
	if err != nil || header.PAXRecords["comment"] != p.Commit {
		return Capture{Failure: "unexpected_archive_commit"}, nil
	}
	if err = os.Chmod(dir, 0711); err != nil {
		return result, err
	}
	name := "intent-" + uuid.NewString()
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = exec.CommandContext(cleanup, "podman", "rm", "-f", "--ignore", name).Run()
	}()
	cpu := float64(limit.CPU) / float64(limit.Wall)
	memory := strconv.FormatInt(limit.Memory, 10) + "m"
	cmd := exec.CommandContext(ctx, "podman", "run", "--rm", "--name", name, "--pull=never",
		"--network=none", "--http-proxy=false", "--cap-drop=all", "--security-opt=no-new-privileges",
		"--user=65534:65534", "--read-only", "--pids-limit=256", "--cpus", fmt.Sprint(cpu),
		"--memory", memory, "--memory-swap", memory, "--timeout", strconv.FormatInt((limit.Wall+999)/1000, 10),
		"--tmpfs", "/tmp:rw,exec,nosuid,nodev,size="+memory, "-v", dir+":/input:ro",
		"--entrypoint=/bin/sh", image, "-c", runScript)
	var out output
	cmd.Stdout = &out
	if err = cmd.Run(); err != nil {
		return Capture{}, err
	}
	if !strict(out.buffer.Bytes(), &result) || result.Failure != "" || result.Commit != "" || !result.Used.Valid() || result.Used.DB != 1 {
		return Capture{Failure: "invalid_fixture_output"}, nil
	}
	result.Commit = header.PAXRecords["comment"]
	return result, nil
}
