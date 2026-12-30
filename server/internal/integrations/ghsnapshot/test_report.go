package ghsnapshot

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

// Only the default branch can enroll a workflow. Prefixes describe job
// responsibilities, never the set of tests a delivery must satisfy.
type reportSource struct {
	Workflow string
	Artifact string
	Format   string
	Target   string
	Files    []string
	Prefixes []string
}

func (c *Client) reportSources(ctx context.Context, installation int64, repo string, pr restPullRequest) (map[string]reportSource, error) {
	if pr.Base.Ref == "" || pr.Base.Ref != pr.Base.Repo.DefaultBranch || pr.Base.SHA == "" {
		return nil, nil
	}
	read, err := c.installationCanRead(ctx, installation, "contents")
	if err != nil {
		return nil, err
	}
	if !read {
		return nil, restStatusError(http.StatusForbidden)
	}
	raw, err := c.restGet(ctx, installation, repo+"/contents/.github/test-evidence.json?ref="+url.QueryEscape(pr.Base.SHA))
	if err != nil {
		return nil, err
	}
	var file struct {
		Content []byte
		Type    string
	}
	var sources map[string]reportSource
	if json.Unmarshal(raw, &file) != nil || file.Type != "file" || json.Unmarshal(file.Content, &sources) != nil {
		return nil, nil
	}
	artifacts := map[string]bool{}
	for job, s := range sources {
		if job == "" || s.Artifact == "" || artifacts[s.Artifact] || !strings.HasPrefix(s.Workflow, ".github/workflows/") ||
			len(s.Prefixes) == 0 || slices.Contains(s.Prefixes, "") || (s.Format != "go" && s.Format != "nextest") {
			return nil, nil
		}
		artifacts[s.Artifact] = true
	}
	return sources, nil
}

// The checkout and test runner have no platform credentials. Only the
// installation client can associate an artifact with a GitHub check.
func (c *Client) testReport(ctx context.Context, installation int64, repo string, number int32, pr restPullRequest, check restCheckRun, source reportSource) (*clauses.TestRun, error) {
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
	type jobStep struct {
		Name, Conclusion string
		Start            time.Time `json:"started_at"`
		End              time.Time `json:"completed_at"`
	}
	var job struct {
		RunID    int64  `json:"run_id"`
		Attempt  int64  `json:"run_attempt"`
		CheckURL string `json:"check_run_url"`
		Name     string
		Steps    []jobStep
	}
	if pr.Base.Ref == "" || pr.Base.Ref != pr.Base.Repo.DefaultBranch {
		return r, nil
	}
	if err := get(fmt.Sprintf("/actions/jobs/%d", check.ID), &job); err != nil {
		return unavailable(err)
	}
	if job.RunID <= 0 || job.Attempt <= 0 || job.Name != check.Name ||
		job.CheckURL != fmt.Sprintf("https://api.github.com%s/check-runs/%d", repo, check.ID) {
		return r, nil
	}
	path := fmt.Sprintf("/actions/runs/%d", job.RunID)
	var run restWorkflowRun
	if err := get(path, &run); err != nil {
		return unavailable(err)
	}
	if run.ID != job.RunID || run.Attempt < job.Attempt || run.CheckSuiteID <= 0 ||
		run.CheckSuiteID != check.CheckSuite.ID || run.HeadSHA != pr.Head.SHA ||
		run.Event == "" || run.Path == "" {
		return r, nil
	}
	// Only a verified run can rule out a namesake from another workflow
	// or trigger. Unknown origins must still prevent a positive verdict.
	if run.Event != "pull_request" || run.Path != source.Workflow {
		return nil, nil
	}
	r.RunID, r.Attempt = run.ID, job.Attempt
	// A partial rerun may leave an independent sibling on its
	// original attempt. Resolve the latest job for this responsibility.
	if run.Attempt > job.Attempt {
		jobs, err := fetchSnapshotPages[struct {
			ID   int64
			Name string
		}](ctx, c, installation, repo+path+"/jobs?filter=latest", "jobs")
		if err != nil {
			return unavailable(err)
		}
		var latest int64
		for _, candidate := range jobs {
			if candidate.Name == check.Name {
				if latest != 0 {
					return r, nil
				}
				latest = candidate.ID
			}
		}
		if latest != check.ID {
			return r, nil
		}
	}
	r.Commit = pr.MergeCommit
	r.Reason = "check_not_passed"
	if check.Status != "completed" || check.Conclusion != "success" {
		return r, nil
	}
	r.Reason = "report_unavailable"
	name := fmt.Sprintf("%s-%d-%d", source.Artifact, run.ID, job.Attempt)
	step := slices.IndexFunc(job.Steps, func(s jobStep) bool { return s.Name == "Publish test evidence" && s.Conclusion == "success" })
	if step < 0 {
		return r, nil
	}
	var list struct {
		Count     int `json:"total_count"`
		Artifacts []struct {
			ID      int64
			Name    string
			Expired bool
			Created time.Time `json:"created_at"`
			Size    int64     `json:"size_in_bytes"`
		}
	}
	if err := get(path+"/artifacts?name="+url.QueryEscape(name), &list); err != nil {
		return unavailable(err)
	}
	if list.Count != 1 || len(list.Artifacts) != 1 {
		return r, nil
	}
	a := list.Artifacts[0]
	upload := job.Steps[step]
	if a.ID <= 0 || a.Expired || a.Name != name || a.Size > 8<<20 || upload.Start.IsZero() ||
		a.Created.Before(upload.Start) || a.Created.After(upload.End) {
		return r, nil
	}
	raw, err := c.restGet(ctx, installation, fmt.Sprintf("%s/actions/artifacts/%d/zip", repo, a.ID))
	if err != nil {
		return unavailable(err)
	}
	r.Reason = "invalid_report"
	report, err := decodeReport(raw, source.Format)
	if err != nil || report.RunID != run.ID || report.Attempt != job.Attempt || report.PR != number ||
		report.Head != pr.Head.SHA || report.Base != pr.Base.SHA || report.Commit != pr.MergeCommit ||
		(len(report.Commit) != 40 && len(report.Commit) != 64) || report.Environment["toolchain"] == "" || report.Environment["target"] == "" ||
		source.Target != "" && source.Target != report.Environment["target"] {
		return r, nil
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
	// The trusted base revision owns the collector. A change to either the
	// workflow or its parser cannot attest to itself.
	r.Reason = "untrusted_collector"
	for _, file := range append([]string{source.Workflow}, source.Files...) {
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
	// GitHub timestamps have second precision. A case cannot finish
	// after its own upload. Keep unrelated cases in the same archive.
	for i, item := range report.Cases {
		if !item.Finished.Before(upload.End.Add(time.Second)) {
			report.Cases[i].Result = "invalid"
		}
	}
	r.Reason = ""
	r.Commit, r.Environment, r.Cases = report.Commit, report.Environment, report.Cases
	r.ReportRef = "https://github.com" + strings.TrimPrefix(repo, "/repos") + path + "/artifacts/" + strconv.FormatInt(a.ID, 10)
	return r, nil
}
