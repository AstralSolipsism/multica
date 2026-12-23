package daemon

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

// dshDiagnosticOutput keeps the tail of a package manager's output; a cut
// inside a multibyte rune would both drop diagnostics and emit invalid UTF-8.
func TestDshDiagnosticOutputPreservesMultibyteTails(t *testing.T) {
	for _, runeText := range []string{"错", "😀", "é"} {
		got := dshDiagnosticOutput([]byte(strings.Repeat(runeText, 3000)))
		if !utf8.ValidString(got) || !strings.HasSuffix(got, runeText) || len(got) > dshProvisionOutputBytes+len("…") {
			t.Fatalf("invalid or discarded UTF-8 tail: bytes=%d suffix=%q", len(got), got[max(0, len(got)-12):])
		}
	}
}

func TestDshProfileMigrationUsesLauncherHomeAndRefusesInstall(t *testing.T) {
	for _, manifest := range []string{
		`{"dependencies":{"@multica-ai/dsh-runtime":"1.0.0"}}`,
		`{"dependencies":{"@multica-ai/dsh-runtime":{"version":"1.0.0"}}}`,
		`{"dependencies":{"@multica-ai/dsh-runtime-extra":"1.0.0"}}`,
		`{"dsh":{"profile":{"bundles":["dsh-profile-multica"]}}}`,
		`{"dsh":{"profile":{"bundles":["@multica-ai/dsh-runtime","dsh-profile-multica"]}}}`,
	} {
		t.Run(manifest, func(t *testing.T) {
			launcher, record := fakeDsh(t)
			home := dshLauncherHome(launcher)
			writeDshProfileManifest(t, home, manifest)
			// The daemon's inherited home is unrelated to the selected launcher.
			t.Setenv("DSH_HOME", t.TempDir())
			t.Setenv(dshProfileBundleEnv, "@multica-ai/dsh-runtime")
			if got := dshMulticaProfileState(launcher); got != dshProfileNeedsMigration {
				t.Fatalf("state = %v, want needs migration", got)
			}
			if got := probeDshMulticaProfile(t.Context(), launcher).verdict; got != dshProbeNeedsMigration {
				t.Fatalf("probe = %v, want needs migration", got)
			}
			if (&Daemon{}).startDshProfileProvision(launcher) {
				t.Fatal("automatic install started over an existing bridge")
			}
			if err := provisionDshMulticaProfile(t.Context(), launcher, slog.New(slog.NewTextHandler(io.Discard, nil))); err == nil || !strings.Contains(err.Error(), dshProfileMigrationReason) {
				t.Fatalf("provision error = %v, want migration refusal", err)
			}
			if got := readRecord(t, record); got != "" {
				t.Fatalf("launcher executed before migration: %s", got)
			}
			got, err := os.ReadFile(filepath.Join(home, "profiles", dshMulticaProfileName, "package.json"))
			if err != nil || string(got) != manifest {
				t.Fatalf("existing bridge changed: %q, %v", got, err)
			}
		})
	}
}
