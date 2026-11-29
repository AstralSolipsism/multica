package daemon

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The discovery loop polls this every tick to decide whether to force a round.
// A file existing is not an installed profile: a refused plugin install leaves
// a manifest that does not name the runtime, and treating that as installed is
// what made the runtime permanently undiagnosable.
func TestDshMulticaProfileState(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DSH_HOME", home)
	launcher := filepath.Join(t.TempDir(), "dsh")
	if err := os.WriteFile(launcher, []byte("#!/bin/sh\nexport DSH_HOME='"+home+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if dshMulticaProfileState(launcher) != dshProfileMissing {
		t.Fatal("profile reported installed before it exists")
	}
	dir := filepath.Join(home, "profiles", dshMulticaProfileName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// DSH's loadProfile falls back to a built-in template (or fails, for a
	// profile that has none) when the manifest is missing, so a bare directory
	// is not an installed profile.
	if dshMulticaProfileState(launcher) != dshProfileMissing {
		t.Fatal("a directory without a manifest was reported as an installed profile")
	}

	absent := []struct {
		name     string
		manifest string
	}{
		{name: "empty object", manifest: "{}\n"},
		{name: "empty dependencies", manifest: "{\"dependencies\":{}}\n"},
		{name: "refused-install skeleton", manifest: dshSkeletonProfileManifest()},
	}
	for _, tc := range absent {
		t.Run(tc.name, func(t *testing.T) {
			writeDshProfileManifest(t, home, tc.manifest)
			if dshMulticaProfileState(launcher) != dshProfileMissing {
				t.Fatal("profile reported installed without the Multica runtime")
			}
		})
	}

	present := []struct {
		name     string
		manifest string
	}{
		{name: "bundle names the runtime", manifest: "{\"dsh\":{\"profile\":{\"bundles\":[\"@multica-ai/dsh-runtime\"]}}}\n"},
	}
	for _, tc := range present {
		t.Run(tc.name, func(t *testing.T) {
			writeDshProfileManifest(t, home, tc.manifest)
			if dshMulticaProfileState(launcher) != dshProfilePresent {
				t.Fatal("profile reported missing")
			}
		})
	}

	writeDshProfileManifest(t, home, "{\n")
	if dshMulticaProfileState(launcher) != dshProfileUnknown {
		t.Fatal("unparseable manifest must defer to the protocol probe")
	}

	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if dshMulticaProfileState(launcher) != dshProfileMissing {
		t.Fatal("removing the profile was not observed; the loop would never force a demotion round")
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
