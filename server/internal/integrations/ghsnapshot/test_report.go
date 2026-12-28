package ghsnapshot

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

const (
	collectorJob      = "labrastro-go-tests"
	collectorWorkflow = ".github/workflows/labrastro-tests.yml"
)

// The checkout and test runner have no platform credentials. Only the
// installation client can associate an artifact with a GitHub check.
func (c *Client) testReport(ctx context.Context, installation int64, repo string, number int32, pr restPullRequest, check restCheckRun) (*clauses.TestRun, error) {
	r := &clauses.TestRun{Reason: "actions_read_unavailable"}
	r.CheckID = check.ID
	grant, err := c.installationGrant(ctx, installation)
	if err != nil {
		return nil, err
	}
	if !grantsRead(grant.permissions, "actions") {
		return r, nil
	}
	if !grantsRead(grant.permissions, "contents") {
		r.Reason = "contents_read_unavailable"
		return r, nil
	}
	get := func(path string, v any) error {
		data, err := c.restGet(ctx, installation, repo+path)
		if err != nil {
			return err
		}
		return json.Unmarshal(data, v)
	}
	unavailable := func(err error) (*clauses.TestRun, error) {
		if _, limited := err.(*RateLimitError); limited {
			return nil, err
		}
		r.Reason = "report_unavailable"
		if err == restStatusError(http.StatusForbidden) || err == restStatusError(http.StatusUnauthorized) {
			r.Reason = "report_access_denied"
		}
		return r, nil
	}
	r.Reason = "unverified_workflow"
	var job struct {
		RunID    int64  `json:"run_id"`
		Attempt  int64  `json:"run_attempt"`
		CheckURL string `json:"check_run_url"`
	}
	if pr.Base.Ref != "main" {
		return r, nil
	}
	if err := get(fmt.Sprintf("/actions/jobs/%d", check.ID), &job); err != nil {
		return unavailable(err)
	}
	if job.RunID <= 0 || job.Attempt <= 0 || !strings.HasSuffix(job.CheckURL, fmt.Sprintf("%s/check-runs/%d", repo, check.ID)) {
		return r, nil
	}
	path := fmt.Sprintf("/actions/runs/%d", job.RunID)
	var run restWorkflowRun
	if err := get(path, &run); err != nil {
		return unavailable(err)
	}
	if run.ID != job.RunID || run.Attempt != job.Attempt ||
		run.CheckSuiteID != check.CheckSuite.ID || run.HeadSHA != pr.Head.SHA ||
		run.Event != "pull_request" || run.Path != collectorWorkflow {
		return r, nil
	}
	r.RunID, r.Attempt = run.ID, run.Attempt
	r.Commit = pr.MergeCommit
	r.Reason = "check_not_passed"
	if check.Status != "completed" || check.Conclusion != "success" {
		return r, nil
	}
	r.Reason = "report_unavailable"
	name := fmt.Sprintf("labrastro-go-%d-%d", run.ID, run.Attempt)
	var list struct {
		Count     int `json:"total_count"`
		Artifacts []struct {
			ID      int64
			Name    string
			Expired bool
			Size    int64 `json:"size_in_bytes"`
		}
	}
	if err := get(path+"/artifacts?name="+name, &list); err != nil {
		return unavailable(err)
	}
	if list.Count != 1 || len(list.Artifacts) != 1 {
		return r, nil
	}
	a := list.Artifacts[0]
	if a.ID <= 0 || a.Expired || a.Name != name || a.Size > 1<<20 {
		return r, nil
	}
	raw, err := c.restGet(ctx, installation, fmt.Sprintf("%s/actions/artifacts/%d/zip", repo, a.ID))
	if err != nil {
		return unavailable(err)
	}
	r.Reason = "invalid_report"
	var report struct {
		RunID       int64  `json:"run_id,string"`
		Attempt     int64  `json:"attempt,string"`
		PR          int32  `json:"pr,string"`
		Commit      string `json:"commit_sha"`
		Head        string `json:"head_sha"`
		Base        string `json:"base_sha"`
		Environment map[string]string
		Cases       []clauses.TestCase
	}
	if !decodeReport(raw, &report) || report.RunID != run.ID || report.Attempt != run.Attempt || report.PR != number ||
		report.Head != pr.Head.SHA || report.Base != pr.Base.SHA || len(report.Commit) != 40 ||
		report.Environment["GOVERSION"] == "" || report.Environment["GOOS"] == "" || report.Environment["GOARCH"] == "" {
		return r, nil
	}
	seen := make(map[string]bool, len(report.Cases))
	for _, item := range report.Cases {
		file, name, _ := strings.Cut(item.Test, "::")
		pkg, test, _ := strings.Cut(item.CaseID, "::")
		if file == "" || pkg == "" || name == "" || name != test || seen[item.CaseID] {
			return r, nil
		}
		seen[item.CaseID] = true
	}
	// Check the actual merge parents even when Actions has dropped its PR list.
	r.Reason = "unverified_checkout"
	var commit struct {
		SHA     string
		Parents []struct{ SHA string }
	}
	if _, err := hex.DecodeString(report.Commit); err != nil {
		return r, nil
	}
	if err := get("/git/commits/"+report.Commit, &commit); err != nil {
		return unavailable(err)
	}
	if commit.SHA != report.Commit || len(commit.Parents) != 2 ||
		commit.Parents[0].SHA != report.Base || commit.Parents[1].SHA != report.Head {
		return r, nil
	}
	// The trusted main revision owns the collector. A change to either the
	// workflow or its parser cannot attest to itself.
	r.Reason = "untrusted_collector"
	for _, file := range []string{collectorWorkflow, "scripts/test-go-evidence.go", ".github/workflows/actions.lock"} {
		var original, actual struct{ SHA string }
		prefix := "/contents/" + file + "?ref="
		if err := get(prefix+report.Base, &original); err != nil {
			return unavailable(err)
		}
		if err := get(prefix+report.Commit, &actual); err != nil {
			return unavailable(err)
		}
		if original.SHA == "" || original.SHA != actual.SHA {
			return r, nil
		}
	}
	r.Reason = ""
	r.Commit, r.Environment, r.Cases = report.Commit, report.Environment, report.Cases
	r.ReportRef = "https://github.com" + strings.TrimPrefix(repo, "/repos") + path + "/artifacts/" + strconv.FormatInt(a.ID, 10)
	return r, nil
}

func decodeReport(raw []byte, dst any) bool {
	reader, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil || len(reader.File) != 1 || reader.File[0].Name != "cases.json" || reader.File[0].UncompressedSize64 > 1<<20 {
		return false
	}
	f, err := reader.File[0].Open()
	if err != nil {
		return false
	}
	defer f.Close()
	body, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	return err == nil && len(body) <= 1<<20 && json.Unmarshal(body, dst) == nil
}
