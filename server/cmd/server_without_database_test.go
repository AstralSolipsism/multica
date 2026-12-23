package cmd

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
)

const serverTestPackage = "github.com/multica-ai/multica/server/cmd/server"

// TestServerTestsRunWithoutDatabase guards cmd/server's TestMain from outside
// that package because nothing inside it can: an os.Exit(0) taken before
// m.Run() when no database is reachable executes no test and still exits 0.
// Both database failures are forced here, so the check also holds on a machine
// that runs Postgres.
func TestServerTestsRunWithoutDatabase(t *testing.T) {
	for _, tc := range []struct{ name, databaseURL string }{
		{"invalid connection string", "not a database URL"},
		{"connection refused", "postgres://nobody:nobody@127.0.0.1:1/nobody?sslmode=disable&connect_timeout=1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// One test that needs no database and one that does: enough to
			// tell "ran, skipping what needs a database" from "ran nothing".
			passed, skipped := runServerTests(t, tc.databaseURL)
			if !passed["TestCacheRedisClientFailsFast"] {
				t.Fatalf("TestCacheRedisClientFailsFast did not pass without a database (passed %v, skipped %v)", passed, skipped)
			}
			if !skipped["TestHealth"] {
				t.Fatalf("TestHealth did not skip without a database (passed %v, skipped %v)", passed, skipped)
			}
		})
	}
}

// runServerTests runs two named tests of the server package with DATABASE_URL
// set to databaseURL, and returns which of them passed and which skipped. Any
// other outcome — a build error, a failing or panicking test, a non-zero
// exit — fails t with the test binary's output.
func runServerTests(t *testing.T, databaseURL string) (passed, skipped map[string]bool) {
	t.Helper()

	args := []string{"test", "-json", "-count=1", "-run", `^(TestCacheRedisClientFailsFast|TestHealth)$`}
	if raceBuild {
		// The build this test runs in, so a -race suite reuses its objects.
		args = append(args, "-race")
	}
	cmd := exec.Command("go", append(args, serverTestPackage)...)
	// Later duplicates win, so a DATABASE_URL of the caller's is overridden.
	cmd.Env = append(os.Environ(), "DATABASE_URL="+databaseURL)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr

	err := cmd.Run()
	passed, skipped = map[string]bool{}, map[string]bool{}
	var output strings.Builder
	packageFailed := false
	dec := json.NewDecoder(&stdout)
	for dec.More() {
		var event struct {
			Action string
			Test   string
			Output string
		}
		if err := dec.Decode(&event); err != nil {
			t.Fatalf("reading go test -json events: %v", err)
		}
		switch {
		case event.Action == "output":
			output.WriteString(event.Output)
		case event.Test == "":
			packageFailed = packageFailed || event.Action == "fail"
		case !strings.Contains(event.Test, "/"):
			switch event.Action {
			case "pass":
				passed[event.Test] = true
			case "skip":
				skipped[event.Test] = true
			case "fail":
				packageFailed = true
			}
		}
	}
	if err != nil || packageFailed {
		t.Fatalf("go %s: %v\n%s", strings.Join(args, " "), err, outputTail(output.String()+stderr.String()))
	}
	return passed, skipped
}

func outputTail(s string) string {
	const max = 4096
	if len(s) > max {
		return s[len(s)-max:]
	}
	return s
}
