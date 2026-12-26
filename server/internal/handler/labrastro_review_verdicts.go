package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroReviewVerdictRoutes(r chi.Router) {
	r.Get("/verdicts", h.reviewVerdicts)
	r.Post("/verdicts", h.reviewVerdicts)
}

type verdictRequest struct {
	releasegate.Patch
	PR       pgtype.UUID   `json:"pull_request_id"`
	Stage    string        `json:"stage_kind"`
	Verdict  string        `json:"verdict"`
	Paths    []string      `json:"reviewed_paths"`
	Digest   string        `json:"contract_snapshot_sha256"`
	Summary  string        `json:"summary"`
	Evidence []pgtype.UUID `json:"evidence_refs"`
}

type verdictItem struct {
	db.IssueReviewVerdict
	ReviewedPaths  []string              `json:"reviewed_paths"`
	ClauseVersions []traceability.Clause `json:"clause_versions"`
	EvidenceRefs   json.RawMessage       `json:"evidence_refs"`
	releasegate.Assessment
	Latest     bool     `json:"latest"`
	Historical bool     `json:"historical,omitempty"`
	Components []string `json:"affected_components,omitempty"`
}

type reviewPatch struct {
	releasegate.Patch
	ID       pgtype.UUID       `json:"pull_request_id"`
	Number   int32             `json:"number"`
	Kind     string            `json:"pull_request_kind"`
	Validity map[string]string `json:"validity"`
	paths    []string
}

type verdictList struct {
	Digest     string         `json:"contract_snapshot_sha256"`
	Patches    []*reviewPatch `json:"patches"`
	Items      []verdictItem  `json:"items"`
	Restricted int            `json:"restricted_cross_project_count"`
}

var reviewStages = []string{"admission", "primary_review", "re_review", "qa"}

func (h *Handler) reviewVerdicts(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	if r.Method == http.MethodPost {
		if !issue.ProjectID.Valid {
			writeEngineeringError(w, baselineError(422, "issue_project_required"))
			return
		}
		var req verdictRequest
		if !decodeEngineering(w, r, &req) {
			return
		}
		item, err := h.recordReviewVerdict(r, issue, req)
		if err != nil {
			writeIssueBaselineBindingLockError(w, err)
			return
		}
		writeJSON(w, 201, item)
		return
	}
	list, err := h.listReviewVerdicts(r, issue)
	if err != nil {
		writeIssueBaselineBindingLockError(w, err)
		return
	}
	writeJSON(w, 200, list)
}

// The binding, not the newest Wiki draft or an unrelated run's receipt,
// selects the applicable contract. Never sign a visible subset as the whole.
func reviewContract(ctx context.Context, q *db.Queries, issue db.Issue, hidden projectaccess.Hidden, projects []pgtype.UUID) (releasegate.Contract, error) {
	terminal, err := issueBaselineBindingTerminal(ctx, q, issue.WorkspaceID, issue.Status)
	if err != nil {
		return releasegate.Contract{}, err
	}
	if terminal {
		return releasegate.Contract{}, baselineError(409, "issue_terminal")
	}
	config, err := q.LabrastroGetEngineering(ctx, db.LabrastroGetEngineeringParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !config.Enabled {
		return releasegate.Contract{}, baselineError(409, "engineering_disabled")
	}
	if err != nil {
		return releasegate.Contract{}, err
	}
	rows, err := q.ListIssueContractTargets(ctx, db.ListIssueContractTargetsParams{WorkspaceID: issue.WorkspaceID, IssueProjectID: issue.ProjectID, IssueID: issue.ID})
	if err != nil {
		return releasegate.Contract{}, err
	}
	if len(rows) != len(projects) {
		return releasegate.Contract{}, baselineError(409, "contract_targets_unavailable")
	}
	for i, row := range rows {
		if !hidden.CanSeeProject(row.TargetProjectID) {
			return releasegate.Contract{}, baselineError(403, "contract_restricted")
		}
		if row.TargetProjectID != projects[i] {
			return releasegate.Contract{}, errIssueBaselineBindingWriteChanged
		}
	}
	// Targets are ordered by project. Reuse the delivery resolver without
	// loading the unrelated background pages used to build a task prompt.
	var direct []traceability.Clause
	for len(rows) > 0 {
		end := 1
		for end < len(rows) && rows[end].TargetProjectID == rows[0].TargetProjectID {
			end++
		}
		clauses, err := projectContractClauses(ctx, q, issue.WorkspaceID, rows[0].TargetProjectID, rows[:end])
		if err != nil {
			return releasegate.Contract{}, err
		}
		direct = append(direct, clauses...)
		rows = rows[end:]
	}
	a := traceability.Assemble(issue.ID.String(), direct)
	return releasegate.ReviewContract(a.ContractAssemblyReceipt), nil
}

func (h *Handler) recordReviewVerdict(r *http.Request, issue db.Issue, req verdictRequest) (verdictItem, error) {
	var item verdictItem
	actor, err := engineeringActor(r)
	if err != nil {
		return item, err
	}
	if !slices.Contains(reviewStages, req.Stage) || !slices.Contains([]string{"approved", "changes_requested", "exempted", "blocked"}, req.Verdict) {
		return item, baselineError(422, "invalid_review_verdict")
	}
	paths, err := util.NormalizeSparsePaths(req.Paths)
	if err != nil || len(paths) == 0 {
		return item, baselineError(422, "invalid_reviewed_paths")
	}
	if !req.PR.Valid || strings.TrimSpace(req.Head) == "" || strings.TrimSpace(req.Base) == "" {
		return item, baselineError(422, "review_patch_required")
	}
	ctx := r.Context()
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return item, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	projects, err := q.ReviewBindingProjects(ctx, db.ReviewBindingProjectsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: issue.ProjectID})
	if err != nil {
		return item, err
	}
	locked, hidden, err := h.lockIssueBaselineBindingWrite(ctx, r, q, issue, projects...)
	if err != nil {
		return item, err
	}
	if !hidden.CanSeeProject(locked.ProjectID) {
		return item, pgx.ErrNoRows
	}
	issue.Status = locked.Status
	contract, err := reviewContract(ctx, q, issue, hidden, projects)
	if err != nil {
		return item, err
	}
	if req.Digest != contract.Digest {
		return item, baselineError(409, "stale_contract")
	}
	if actor.task.Valid {
		digest, err := q.ReviewTaskContract(ctx, db.ReviewTaskContractParams{WorkspaceID: issue.WorkspaceID, IssueProjectID: issue.ProjectID, IssueID: issue.ID, TaskID: actor.task, AgentID: actor.id})
		if err != nil {
			return item, err
		}
		if digest != contract.Digest {
			return item, baselineError(409, "stale_contract")
		}
	}
	evidence, err := q.ReviewEvidence(ctx, db.ReviewEvidenceParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Ids: req.Evidence})
	if errors.Is(err, pgx.ErrNoRows) {
		return item, baselineError(422, "invalid_review_evidence")
	}
	if err != nil {
		return item, err
	}
	pr, err := q.LockReviewPatch(ctx, db.LockReviewPatchParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ID: req.PR})
	if err != nil {
		return item, err
	}
	if req.Head != pr.HeadSha || req.Base != pr.BaseSha {
		return item, baselineError(409, "stale_patch")
	}
	versions, err := json.Marshal(contract.Clauses)
	if err != nil {
		return item, err
	}
	files, err := json.Marshal(paths)
	if err != nil {
		return item, err
	}
	row, err := q.CreateReviewVerdict(ctx, db.CreateReviewVerdictParams{
		WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID, PullRequestKind: pr.Kind, PullRequestID: req.PR,
		HeadSha: pr.HeadSha, BaseSha: pr.BaseSha, StageKind: req.Stage, Verdict: req.Verdict, ReviewedPaths: files,
		ContractSnapshotSha256: contract.Digest, TargetProjectIds: slices.Compact(projects), ClauseVersions: versions,
		Summary: req.Summary, EvidenceRefs: evidence, ActorType: actor.kind, ActorID: actor.id, TaskID: actor.task,
	})
	if err != nil {
		return item, err
	}
	item = verdictItem{IssueReviewVerdict: row, ReviewedPaths: paths, ClauseVersions: contract.Clauses, EvidenceRefs: evidence, Latest: true}
	item.Assessment = releasegate.Assess(&releasegate.Review{Patch: req.Patch, Contract: contract, ReviewedPaths: paths}, req.Patch, contract, nil, false)
	return item, tx.Commit(ctx)
}

func (h *Handler) listReviewVerdicts(r *http.Request, issue db.Issue) (verdictList, error) {
	ctx, q := r.Context(), h.Queries
	result := verdictList{Items: []verdictItem{}, Patches: []*reviewPatch{}}
	hidden, err := issueBaselineHiddenProjects(ctx, r, q, issue.WorkspaceID)
	if err != nil {
		return result, err
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		return result, pgx.ErrNoRows
	}
	ids := []pgtype.UUID{issue.ID}
	rows, err := q.ListReviewVerdicts(ctx, db.ListReviewVerdictsParams{WorkspaceID: issue.WorkspaceID, IssueIds: ids})
	if err != nil {
		return result, err
	}
	patches, err := q.ListReviewPatches(ctx, db.ListReviewPatchesParams{WorkspaceID: issue.WorkspaceID, IssueIds: ids, ProjectIds: []pgtype.UUID{issue.ProjectID}})
	if err != nil {
		return result, err
	}
	// Readable evidence outlives its active contract. A disabled or restricted
	// contract is not equivalent to an active contract with zero obligations.
	var contract releasegate.Contract
	active := false
	if issue.ProjectID.Valid {
		projects, err := q.ReviewBindingProjects(ctx, db.ReviewBindingProjectsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: issue.ProjectID})
		if err != nil {
			return result, err
		}
		contract, err = reviewContract(ctx, q, issue, hidden, projects)
		var unavailable *engineeringError
		if err != nil && !errors.As(err, &unavailable) && !errors.Is(err, errIssueBaselineBindingWriteChanged) {
			return result, err
		}
		active = err == nil
	}
	view := verdictContext{issue: issue, contract: contract, active: active}
	return view.assessVerdicts(ctx, q, hidden, rows, patches, r.URL.Query())
}

type verdictContext struct {
	issue    db.Issue
	contract releasegate.Contract
	active   bool
}

// The matrix batches the same timelines without requesting a path delta.
func (view verdictContext) assessVerdicts(ctx context.Context, q *db.Queries, hidden projectaccess.Hidden, rows []db.IssueReviewVerdict, patches []db.ListReviewPatchesRow, query url.Values) (verdictList, error) {
	result := verdictList{Digest: view.contract.Digest, Items: []verdictItem{}, Patches: []*reviewPatch{}}
	delta, err := util.NormalizeSparsePaths(query["changed_path"])
	if err != nil || (query.Has("changed_path") && !query.Has("since")) {
		return result, baselineError(400, "invalid_review_delta")
	}
	if !view.active && len(rows) == 0 && !query.Has("since") {
		return result, nil
	}
	byPR := make(map[pgtype.UUID]*reviewPatch, len(patches))
	for _, row := range patches {
		p := reviewPatch{Patch: releasegate.Patch{Head: row.HeadSha, Base: row.BaseSha}, ID: row.ID, Kind: row.Kind, Number: row.PrNumber, Validity: map[string]string{}}
		for _, stage := range reviewStages {
			p.Validity[stage] = "missing"
		}
		var findings []boundaries.Finding
		if err = json.Unmarshal(row.Findings, &findings); err != nil {
			return result, err
		}
		for _, f := range findings {
			if f.File != "" && f.Rule != "unverified_test" {
				p.paths = append(p.paths, f.File)
			}
		}
		byPR[row.ID] = &p
		result.Patches = append(result.Patches, &p)
	}
	type decision struct {
		pr    pgtype.UUID
		stage string
	}
	seen := map[decision]bool{}
	matched := false
	for _, row := range rows {
		pr := row.PullRequestID
		key := decision{pr, row.StageKind}
		historical := !view.active || row.ProjectID != view.issue.ProjectID
		latest := !historical && !seen[key]
		if latest {
			seen[key] = true
		}
		// A hidden later decision must never revive an older approval.
		if !hidden.CanSeeProject(row.ProjectID) || !hidden.CanSeeProjects(row.TargetProjectIds) {
			result.Restricted++
			continue
		}
		item := verdictItem{IssueReviewVerdict: row, EvidenceRefs: row.EvidenceRefs, Latest: latest, Historical: historical}
		if err = json.Unmarshal(row.ClauseVersions, &item.ClauseVersions); err != nil {
			return result, err
		}
		if err = json.Unmarshal(row.ReviewedPaths, &item.ReviewedPaths); err != nil {
			return result, err
		}
		review := releasegate.Review{
			Patch:    releasegate.Patch{Head: row.HeadSha, Base: row.BaseSha},
			Contract: releasegate.Contract{Digest: row.ContractSnapshotSha256, Clauses: item.ClauseVersions}, ReviewedPaths: item.ReviewedPaths,
		}
		var patch releasegate.Patch
		var paths []string
		current := byPR[pr]
		if current != nil && current.Kind == row.PullRequestKind {
			patch, paths = current.Patch, current.paths
		}
		complete := query.Get("since") == row.ID.String()
		if complete {
			if patch.Head == "" || patch.Base == "" || query.Get("head_sha") != patch.Head || query.Get("base_sha") != patch.Base {
				return result, baselineError(409, "stale_patch")
			}
			matched, paths = true, delta
		}
		if historical {
			item.Assessment = releasegate.Assess(nil, patch, view.contract, nil, false)
		} else {
			item.Assessment = releasegate.Assess(&review, patch, view.contract, paths, complete)
		}
		if current != nil && latest {
			current.Validity[row.StageKind] = item.Validity
		}
		result.Items = append(result.Items, item)
	}
	if query.Has("since") && !matched {
		return result, pgx.ErrNoRows
	}
	if query != nil && slices.ContainsFunc(result.Items, func(v verdictItem) bool { return len(v.IncrementalRecheckPaths) > 0 }) {
		err = reviewComponents(ctx, q, view.issue, view.contract, result.Items)
	}
	return result, err
}

// Resolve path ownership once for the entire timeline, against the same model
// selection used for boundary checks. Missing coverage cannot validate a patch.
func reviewComponents(ctx context.Context, q *db.Queries, issue db.Issue, contract releasegate.Contract, items []verdictItem) error {
	row, err := boundaryRevision(ctx, q, issue, "")
	var selection *engineeringError
	if errors.As(err, &selection) || err == nil && !row.ProjectBaselineRevision.ID.Valid {
		return nil
	}
	if err != nil {
		return err
	}
	model, err := wikiC4Model(ctx, row.ProjectBaselinePage, row.ProjectBaselineRevision)
	if err != nil {
		// A compiler outage must not hide historical decisions or paths.
		for i := range items {
			if len(items[i].IncrementalRecheckPaths) > 0 {
				items[i].ScopeIncomplete = true
			}
		}
		return nil
	}
	idx, err := c4.NewOwnership(model)
	if err != nil {
		return nil
	}
	s := engineeringState{q: q, project: db.Project{ID: issue.ProjectID, WorkspaceID: issue.WorkspaceID}}
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		return err
	}
	bound := make(map[string][]traceability.Clause)
	for _, c := range contract.Clauses {
		bound[c.ClauseID] = append(bound[c.ClauseID], c)
	}
	for i := range items {
		item := &items[i]
		for _, file := range item.IncrementalRecheckPaths {
			owner, _ := idx.OwnerOf(file)
			if owner == nil || slices.Contains(item.Components, owner.FQN) {
				continue
			}
			item.Components = append(item.Components, owner.FQN)
			for _, ref := range componentItem(*owner, catalog.refs).Clauses {
				for _, c := range bound[ref.ID.String()] {
					if !slices.Contains(item.AffectedClauses, c) {
						item.AffectedClauses = append(item.AffectedClauses, c)
					}
				}
			}
		}
	}
	return nil
}
