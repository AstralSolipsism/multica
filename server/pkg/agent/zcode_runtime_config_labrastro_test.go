package agent

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func zcodeFixtureRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func writeZcodeFixture(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestZcodeScriptEntrypointsImportDesktopConnections(t *testing.T) {
	for _, entry := range []string{"direct cjs", "symlink cjs", "symlink mjs", "shell wrapper"} {
		t.Run(entry, func(t *testing.T) {
			if runtime.GOOS == "windows" && strings.HasPrefix(entry, "symlink") {
				t.Skip("symlinks need extra privileges on Windows")
			}
			root := filepath.Join(zcodeFixtureRoot(t), "My Apps")
			script := filepath.Join(root, "resources", "glm", "zcode.cjs")
			if entry == "symlink mjs" {
				script = filepath.Join(filepath.Dir(script), "zcode.mjs")
			}
			builtin := filepath.Join(root, "resources", "config", "provider", "zcode-builtin.json")
			writeZcodeFixture(t, script, "")
			writeZcodeFixture(t, builtin, "{}")
			writeZcodeFixture(t, filepath.Join(root, ".zcode", "v2", "config.json"), `{"provider":{"builtin:bigmodel-coding-plan":{"enabled":true,"kind":"anthropic","options":{"apiKey":"test-secret"},"models":{"GLM-5.3":{}}}}}`)
			executable := script
			if entry != "direct cjs" {
				executable = filepath.Join(root, "bin", "zcode")
				if err := os.MkdirAll(filepath.Dir(executable), 0o755); err != nil {
					t.Fatal(err)
				}
				if entry == "shell wrapper" {
					writeZcodeFixture(t, executable, "#!/bin/sh\nexec node \""+script+"\" \"$@\"\n")
				} else if err := os.Symlink(script, executable); err != nil {
					t.Fatal(err)
				}
			}
			env, cleanup, err := prepareZcodeRuntimeEnv(executable, []string{"ZCODE_DATA_BASE_DIR=" + root})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(cleanup)
			if got := zcodeEnvValue(env, "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"); got != builtin {
				t.Fatalf("builtin config = %q, want %q", got, builtin)
			}
			data, err := os.ReadFile(zcodeEnvValue(env, zcodePersonalConfigEnv))
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(data), "test-secret") {
				t.Fatal("enabled Desktop connection was not imported")
			}
		})
	}
}

func TestZcodeDesktopProviderAccessTypes(t *testing.T) {
	for _, tc := range []struct{ sourceID, accessType string }{
		{"builtin:bigmodel-coding-plan", "zhipu-coding-plan-api-key"},
		{"builtin:zai-coding-plan", "zhipu-coding-plan-api-key"},
		{"custom", "api-key"},
		{"custom-coding-plan", "api-key"},
		{"builtin:bigmodel", "api-key"},
	} {
		sourceID := tc.sourceID
		t.Run(sourceID, func(t *testing.T) {
			root := t.TempDir()
			script := filepath.Join(root, "glm", "zcode.cjs")
			writeZcodeFixture(t, filepath.Join(root, "config", "provider", "zcode-builtin.json"), "{}")
			writeZcodeFixture(t, filepath.Join(root, ".zcode", "v2", "config.json"), `{"provider":{"`+sourceID+`":{"enabled":true,"kind":"anthropic","options":{"apiKey":"test-secret"},"models":{"GLM-5.3":{}}}}}`)
			env, cleanup, err := prepareZcodeRuntimeEnv(script, []string{"ZCODE_DATA_BASE_DIR=" + root})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(cleanup)
			var snapshot struct {
				Config struct {
					Providers struct {
						Rules []struct {
							Config struct {
								Access struct{ Type, APIKey string }
							}
						} `json:"providerRules"`
					} `json:"providerConfigRules"`
				}
			}
			if err := readZcodeConfig(zcodeEnvValue(env, zcodePersonalConfigEnv), &snapshot); err != nil {
				t.Fatal(err)
			}
			if len(snapshot.Config.Providers.Rules) != 1 {
				t.Fatal("expected one imported provider")
			}
			access := snapshot.Config.Providers.Rules[0].Config.Access
			if access.Type != tc.accessType || access.APIKey != "test-secret" {
				t.Fatalf("access = %+v, want type %q with original key", access, tc.accessType)
			}
		})
	}
}

func TestZcodeLauncherResolutionBoundaries(t *testing.T) {
	root := zcodeFixtureRoot(t)
	script := filepath.Join(root, "zcode.cjs")
	writeZcodeFixture(t, script, "")
	for name, content := range map[string]string{
		"native":   "\x7fELF " + script,
		"missing":  "#!/bin/sh\nexec node '" + filepath.Join(root, "missing.cjs") + "'",
		"relative": "#!/bin/sh\nexec node zcode.cjs",
		"comment":  "#!/bin/sh\n# " + script + "\nexec zcode-native",
		"large":    "#!/bin/sh\n" + strings.Repeat("# padding\n", 8<<10) + "exec node '" + script + "'",
	} {
		t.Run(name, func(t *testing.T) {
			executable := filepath.Join(root, name)
			writeZcodeFixture(t, executable, content)
			if got := resolveZcodeScript(executable); got != executable {
				t.Fatalf("resolved %q, want original %q", got, executable)
			}
		})
	}
}

func TestZcodeBuiltinProviderConfigLayouts(t *testing.T) {
	for _, layout := range []string{"desktop", "cli bundle", "standalone"} {
		t.Run(layout, func(t *testing.T) {
			root := t.TempDir()
			script := filepath.Join(root, "bin", "zcode.mjs")
			var builtin string
			switch layout {
			case "desktop":
				builtin = filepath.Join(root, "config", "provider", "zcode-builtin.json")
			case "cli bundle":
				builtin = filepath.Join(root, "bin", "provider", "zcode-builtin.json")
			case "standalone":
				builtin = filepath.Join(root, "agent", "provider", "zcode-builtin.json")
			}
			writeZcodeFixture(t, builtin, "{}")
			if got := zcodeBuiltinProviderConfig(script); got != builtin {
				t.Fatalf("builtin config = %q, want %q", got, builtin)
			}
			env := []string{"ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=/explicit/builtin.json"}
			if got := zcodeRuntimeEnv(script, env); !reflect.DeepEqual(got, env) {
				t.Fatal("explicit builtin configuration was replaced")
			}
		})
	}
}
