package intentmodel

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

// Only the administrator's installed tools are used. No package resolution,
// shell, inherited credentials, Java options or Node preload hooks at runtime.
type runner struct {
	ctx     context.Context
	dir     string
	limits  limits
	used    limits
	tools   map[string]any
	samples int
}

func newRunner(ctx context.Context, l limits, tools map[string]any) (*runner, error) {
	dir, err := os.MkdirTemp("", "intent-")
	if err != nil {
		return nil, errors.New("model_workspace_unavailable")
	}
	return &runner{ctx: ctx, dir: dir, limits: l, tools: tools}, nil
}

func (r *runner) close() { os.RemoveAll(r.dir) }

func (r *runner) file(name string) string { return filepath.Join(r.dir, name) }

func (r *runner) write(name, data string) error {
	if os.WriteFile(r.file(name), []byte(data), 0600) != nil {
		return errors.New("model_workspace_unavailable")
	}
	return nil
}

const javaPolicy = `grant {
 permission java.lang.RuntimePermission "accessDeclaredMembers";
 permission java.lang.reflect.ReflectPermission "suppressAccessChecks";
 permission java.io.FilePermission "${user.dir}/Intent.vdmsl", "read";
 permission java.util.PropertyPermission "*","read";
};`

func (r *runner) vdm(code, expression string) ([]byte, error) {
	jar := os.Getenv("VDMJ_JAR")
	b, err := os.ReadFile(jar)
	// dk.au.ece.vdmj:vdmj:4.7.0
	if err != nil || !filepath.IsAbs(jar) || digest(string(b)) != "cb512aa62ae5870fb0b5e12dba1ee9019a55cc77e61c3b5257564289e964236f" {
		return nil, errors.New("vdmj_4.7.0_unavailable")
	}
	if err = r.write("Intent.vdmsl", code); err != nil {
		return nil, err
	}
	if err = r.write("vdm.policy", javaPolicy); err != nil {
		return nil, err
	}
	args := []string{"-XX:ActiveProcessorCount=2", "-XX:+UseSerialGC", "-XX:CompressedClassSpaceSize=32m", "-XX:ReservedCodeCacheSize=32m", "-XX:MaxMetaspaceSize=64m", "-Xmx64m"}
	ver, status, err := r.command("java", append(args, "--version")...)
	if err != nil {
		return nil, err
	}
	fields := strings.Fields(string(ver))
	if status != 0 || len(fields) < 2 || !strings.HasPrefix(fields[1], "17.") {
		return nil, errors.New("java_17_required")
	}
	r.tools["java"] = fields[1]
	r.tools["vdmj"] = "4.7.0"
	out, status, err := r.command("java", append(args, "-Djava.security.manager", "-Djava.security.policy==vdm.policy", "-jar", jar, "-vdmsl", "-q", "-w", "-c", "UTF-8", "-e", expression, "Intent.vdmsl")...)
	if err != nil {
		return nil, err
	}
	if status != 0 {
		return nil, errors.New("vdmj_parse_type_or_evaluation_failed")
	}
	return out, nil
}

func (r *runner) quintCLI() (string, error) {
	cli, err := exec.LookPath("quint")
	if err != nil {
		return "", errors.New("quint_unavailable")
	}
	cli, err = filepath.EvalSymlinks(cli)
	if err != nil {
		return "", errors.New("quint_unavailable")
	}
	root := filepath.Clean(filepath.Join(filepath.Dir(cli), "../.."))
	b, err := os.ReadFile(filepath.Join(root, "package.json"))
	var pkg struct{ Name, Version string }
	if err != nil || json.Unmarshal(b, &pkg) != nil || pkg.Name != "@informalsystems/quint" || pkg.Version != "0.35.1" {
		return "", errors.New("quint_0.35.1_required")
	}
	ver, status, err := r.command("node", "--version")
	if err != nil {
		return "", err
	}
	if status != 0 || !strings.HasPrefix(string(ver), "v24.") {
		return "", errors.New("node_24_required")
	}
	r.tools["node"] = strings.TrimSpace(string(ver))
	r.tools["quint"] = pkg.Version
	return cli, nil
}

func simulate[T any](r *runner, cli, file, action, invariant string, q sampling) (simulation[T], error) {
	modules := filepath.Clean(filepath.Join(filepath.Dir(cli), "../../../.."))
	// Two policies may name the same action. Never consume another run's ITF.
	r.samples++
	stem := strconv.Itoa(r.samples)
	report, trace := stem+".json", stem+".itf.json"
	_, status, err := r.command("node", "--jitless", "--max-old-space-size=128", "--permission", "--allow-fs-read="+modules, "--allow-fs-read="+r.file(file), "--allow-fs-write="+r.file(report), "--allow-fs-write="+r.file(trace), cli, "run", file, "--backend=typescript", "--step="+action, "--invariant="+invariant,
		"--max-steps="+strconv.Itoa(q.MaxSteps), "--max-samples="+strconv.Itoa(q.MaxSamples), "--seed="+strconv.FormatUint(q.Seed, 10), "--out="+report, "--out-itf="+trace)
	if err != nil {
		return simulation[T]{}, err
	}
	b, err := os.ReadFile(r.file(report))
	var sim simulation[T]
	if err != nil || json.Unmarshal(b, &sim) != nil || !(status == 0 && sim.Status == "ok" || status == 1 && sim.Status == "violation") {
		return sim, errors.New("quint_check_failed")
	}
	b, err = os.ReadFile(r.file(trace))
	if err != nil || json.Unmarshal(b, &sim.ITF) != nil || sim.ITF.Meta.Status != sim.Status {
		return sim, errors.New("invalid_quint_trace")
	}
	return sim, nil
}
