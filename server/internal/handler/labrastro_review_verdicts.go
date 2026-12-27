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
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/issueworkflow"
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
	PR         pgtype.UUID   `json:"pull_request_id"`
	Stage      string        `json:"stage_kind"`
	Verdict    string        `json:"verdict"`
	Paths      []string      `json:"reviewed_paths"`
	Digest     string        `json:"contract_snapshot_sha256"`
	Summary    string        `json:"summary"`
	Evidence   []pgtype.UUID `json:"evidence_refs"`
	TestPassed []pgtype.UUID `json:"test_passed_refs"`
}

type verdictItem struct {
	db.IssueReviewVerdict
	ReviewedPaths  []string           `json:"reviewed_paths"`
	ClauseVersions []clauses.Clause   `json:"clause_versions"`
	EvidenceRefs   []clauses.Evidence `json:"evidence_refs"`
	releasegate.Assessment
	Latest         bool     `json:"latest"`
	SourceMismatch bool     `json:"source_mismatch,omitempty"`
	Historical     bool     `json:"historical,omitempty"`
	Components     []string `json:"affected_components,omitempty"`
}

func (v verdictItem) decision() clauses.Verdict {
	return clauses.Verdict{ID: v.ID.String(), PR: v.PullRequestID.String(), Head: v.HeadSha, Base: v.BaseSha,
		Reviewer: clauses.Reviewer{ActorType: v.ActorType, ActorID: v.ActorID.String()}, SourceMismatch: v.SourceMismatch,
		Stage: v.StageKind, Outcome: v.Verdict, Validity: v.Validity, Latest: v.Latest, Summary: v.Summary,
		CreatedAt: v.CreatedAt.Time, Evidence: v.EvidenceRefs}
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
	contract     releasegate.Contract
	boundaryGaps map[string]boundaries.Finding
	Digest       string         `json:"contract_snapshot_sha256"`
	Patches      []*reviewPatch `json:"patches"`
	Items        []verdictItem  `json:"items"`
	Restricted   int            `json:"restricted_cross_project_count"`
}

var reviewStages = []string{"admission", "primary_review", "re_review", "qa"}

type reviewWorkflow struct {
	def     *issueworkflow.Definition
	project db.Project
	members map[reviewMembership]bool
}

type reviewMembership struct {
	squad pgtype.UUID
	kind  string
	id    pgtype.UUID
}

// Share one roster lookup across all delivery projects and both review steps.
func loadReviewWorkflows(ctx context.Context, q *db.Queries, ws pgtype.UUID, projects ...pgtype.UUID) (map[pgtype.UUID]reviewWorkflow, error) {
	workflows := map[pgtype.UUID]reviewWorkflow{}
	members := map[reviewMembership]bool{}
	var squads []pgtype.UUID
	for _, id := range projects {
		if _, ok := workflows[id]; ok {
			continue
		}
		def, project, err := issueworkflow.ForProject(ctx, q, ws, id)
		if err != nil {
			return nil, err
		}
		if def == nil {
			continue
		}
		workflows[id] = reviewWorkflow{def, project, members}
		for _, status := range []string{issuestatus.InReview, "qa"} {
			step, _ := def.Step(status)
			kind, handler, ok := issueworkflow.ResolveHandler(step, project, "", pgtype.UUID{})
			if ok && kind == issueworkflow.HandlerSquad {
				squads = append(squads, handler)
			}
		}
	}
	if len(squads) > 0 {
		rows, err := q.ListReviewSquadMembers(ctx, db.ListReviewSquadMembersParams{WorkspaceID: ws, SquadIds: squads})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			members[reviewMembership{r.SquadID, "agent", r.LeaderID}] = true
			if r.MemberID.Valid {
				members[reviewMembership{r.SquadID, r.MemberType.String, r.MemberID}] = true
			}
		}
	}
	return workflows, nil
}

type reviewSource struct {
	kind string
	id   pgtype.UUID
	step string
}

// Match the delivery project's handoff, even when the issue has since moved.
// A squad's agent acts for the squad only on a run belonging to that step.
func (w reviewWorkflow) accepts(stage, creatorType string, creatorID pgtype.UUID, actor reviewSource) bool {
	if w.def == nil {
		return false
	}
	status := issuestatus.InReview
	if stage == "qa" {
		status = "qa"
	}
	step, _ := w.def.Step(status)
	if !step.HandsOff() {
		return true
	}
	kind, id, ok := issueworkflow.ResolveHandler(step, w.project, creatorType, creatorID)
	if !ok || actor.kind == "agent" && actor.step != status {
		return false
	}
	if kind == issueworkflow.HandlerSquad {
		return w.members[reviewMembership{id, actor.kind, actor.id}]
	}
	return actor.kind == kind && actor.id == id
}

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
func reviewContract(ctx context.Context, q *db.Queries, issue db.Issue, hidden projectaccess.Hidden, projects []pgtype.UUID, forRelease bool) (releasegate.Contract, error) {
	// Verdicts on a closed issue stay historical. A release check must still
	// evaluate the pinned versions before allowing a new transition.
	if !forRelease {
		terminal, err := issueBaselineBindingTerminal(ctx, q, issue.WorkspaceID, issue.Status)
		if err != nil {
			return releasegate.Contract{}, err
		}
		if terminal {
			return releasegate.Contract{}, baselineError(409, "issue_terminal")
		}
	}
	config, err := q.LabrastroGetEngineering(ctx, db.LabrastroGetEngineeringParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !config.Enabled {
		return releasegate.Contract{}, baselineError(409, "engineering_disabled")
	}
	if err != nil {
		return releasegate.Contract{}, err
	}
	rows, err := q.ListIssueContractTargets(ctx, db.ListIssueContractTargetsParams{
		WorkspaceID: issue.WorkspaceID, IssueProjectID: issue.ProjectID, IssueID: issue.ID, IncludeTerminal: forRelease,
	})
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
	a, _, err := directIssueContract(ctx, q, issue.WorkspaceID, issue.ID, rows, hidden)
	if err != nil {
		return releasegate.Contract{}, err
	}
	contract := releasegate.ReviewContract(a.ContractAssemblyReceipt)
	contract.Incomplete = len(contract.Clauses) != len(rows)
	return contract, nil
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
	if len(req.TestPassed) > 0 && (req.Stage == "admission" || req.Verdict != "approved") {
		return item, baselineError(422, "invalid_review_evidence")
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
	contract, err := reviewContract(ctx, q, issue, hidden, projects, false)
	if err != nil {
		return item, err
	}
	if contract.Incomplete {
		return item, baselineError(409, "contract_targets_unavailable")
	}
	if req.Digest != contract.Digest {
		return item, baselineError(409, "stale_contract")
	}
	source := reviewSource{kind: actor.kind, id: actor.id}
	if actor.task.Valid {
		task, err := q.ReviewTaskContract(ctx, db.ReviewTaskContractParams{WorkspaceID: issue.WorkspaceID, IssueProjectID: issue.ProjectID, IssueID: issue.ID, TaskID: actor.task, AgentID: actor.id})
		if err != nil {
			return item, err
		}
		if task.Snapshot != contract.Digest {
			return item, baselineError(409, "stale_contract")
		}
		source.step = task.ClaimedStep
	}
	workflows, err := loadReviewWorkflows(ctx, q, issue.WorkspaceID, issue.ProjectID)
	if err != nil {
		return item, err
	}
	if !workflows[issue.ProjectID].accepts(req.Stage, issue.CreatorType, issue.CreatorID, source) {
		return item, baselineError(403, "review_source_mismatch")
	}
	evidence, err := q.ReviewEvidence(ctx, db.ReviewEvidenceParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Ids: req.Evidence, PassedIds: req.TestPassed})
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
	item = verdictItem{IssueReviewVerdict: row, ReviewedPaths: paths, ClauseVersions: contract.Clauses, Latest: true}
	if err = json.Unmarshal(evidence, &item.EvidenceRefs); err != nil {
		return item, err
	}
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
	patches, err := q.ListReviewPatches(ctx, db.ListReviewPatchesParams{WorkspaceID: issue.WorkspaceID, IssueIds: ids, ProjectIds: []pgtype.UUID{issue.ProjectID}})
	if err != nil {
		return result, err
	}
	return loadReviewTimeline(ctx, q, issue, hidden, patches, reviewTimelineOptions{query: r.URL.Query()})
}

type reviewTimelineOptions struct {
	query          url.Values
	bindingProject pgtype.UUID
	forRelease     bool
}

func loadReviewTimeline(ctx context.Context, q *db.Queries, issue db.Issue, hidden projectaccess.Hidden, patches []db.ListReviewPatchesRow, opts reviewTimelineOptions) (verdictList, error) {
	var result verdictList
	ids := []pgtype.UUID{issue.ID}
	rows, err := q.ListReviewVerdicts(ctx, db.ListReviewVerdictsParams{WorkspaceID: issue.WorkspaceID, IssueIds: ids})
	if err != nil {
		return result, err
	}
	// Readable evidence outlives its active contract. A disabled or restricted
	// contract is not equivalent to an active contract with zero obligations.
	var contract releasegate.Contract
	active := false
	if issue.ProjectID.Valid {
		// During a move the bindings still belong to the locked row. The
		// destination determines which workflow and approvals are current.
		bindingProject := opts.bindingProject
		if !bindingProject.Valid {
			bindingProject = issue.ProjectID
		}
		projects, err := q.ReviewBindingProjects(ctx, db.ReviewBindingProjectsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: bindingProject})
		if err != nil {
			return result, err
		}
		bound := issue
		if len(projects) > 0 {
			bound.ProjectID = bindingProject
		}
		contract, err = reviewContract(ctx, q, bound, hidden, projects, opts.forRelease)
		var unavailable *engineeringError
		if err != nil && !errors.As(err, &unavailable) && !errors.Is(err, errIssueBaselineBindingWriteChanged) {
			return result, err
		}
		active = err == nil
	}
	view := verdictContext{issue: issue, contract: contract, active: active}
	if active && len(rows) > 0 {
		workflows, err := loadReviewWorkflows(ctx, q, issue.WorkspaceID, issue.ProjectID)
		if err != nil {
			return result, err
		}
		view.workflow = workflows[issue.ProjectID]
	}
	list, err := view.assessVerdicts(ctx, q, hidden, rows, patches, opts.query)
	list.contract = contract
	list.contract.Incomplete = !active || contract.Incomplete
	if err != nil {
		return result, err
	}
	refs := reviewReferences{}
	refs.collect(list.Items)
	if len(refs) > 0 {
		_, err = refs.resolve(ctx, q, issue.WorkspaceID, ids)
	}
	return list, err
}

// Both the issue timeline and the matrix recheck the same pinned references.
// The matrix shares each resolved slice across all clauses in the verdict.
type reviewRef struct{ issue, id pgtype.UUID }
type reviewReferences map[reviewRef][]*clauses.Evidence

func (refs reviewReferences) collect(items []verdictItem) {
	for _, v := range items {
		for i := range v.EvidenceRefs {
			e := &v.EvidenceRefs[i]
			e.Unavailable = true
			key := reviewRef{v.IssueID, parseUUID(e.ID)}
			refs[key] = append(refs[key], e)
		}
	}
}

func (refs reviewReferences) resolve(ctx context.Context, q *db.Queries, ws pgtype.UUID, issues []pgtype.UUID) ([]db.ListTraceabilityEvidenceRow, error) {
	ids := make([]pgtype.UUID, 0, len(refs))
	for key := range refs {
		ids = append(ids, key.id)
	}
	rows, err := q.ListTraceabilityEvidence(ctx, db.ListTraceabilityEvidenceParams{WorkspaceID: ws, IssueIds: issues, RefIds: ids})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		for _, e := range refs[reviewRef{row.IssueID, row.ID}] {
			e.Unavailable = e.Revision != row.Revision
		}
	}
	return rows, nil
}

type verdictContext struct {
	issue    db.Issue
	contract releasegate.Contract
	active   bool
	workflow reviewWorkflow
}

// The matrix batches the same timelines without requesting a path delta.
func (view verdictContext) assessVerdicts(ctx context.Context, q *db.Queries, hidden projectaccess.Hidden, rows []db.ListReviewVerdictsRow, patches []db.ListReviewPatchesRow, query url.Values) (verdictList, error) {
	result := verdictList{Digest: view.contract.Digest, Items: []verdictItem{}, Patches: []*reviewPatch{}}
	delta, err := util.NormalizeSparsePaths(query["changed_path"])
	if err != nil || (query.Has("changed_path") && !query.Has("since")) {
		return result, baselineError(400, "invalid_review_delta")
	}
	if !view.active && len(rows) == 0 && !query.Has("since") {
		return result, nil
	}
	result.boundaryGaps = map[string]boundaries.Finding{}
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
		// Carry one actionable example per report into the release audit.
		// The full set stays on the original boundary check.
		if row.BoundaryStatus == "passed_with_unknowns" {
			if i := slices.IndexFunc(findings, func(f boundaries.Finding) bool { return f.MissingBasis != "" }); i >= 0 {
				result.boundaryGaps[row.CheckID.String()] = findings[i]
			}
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
	for _, record := range rows {
		row := record.IssueReviewVerdict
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
		item := verdictItem{IssueReviewVerdict: row, Latest: latest, Historical: historical}
		if err = json.Unmarshal(row.EvidenceRefs, &item.EvidenceRefs); err != nil {
			return result, err
		}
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
			source := reviewSource{row.ActorType, row.ActorID, record.ClaimedStep}
			item.SourceMismatch = !view.workflow.accepts(row.StageKind, record.CreatorType, record.CreatorID, source)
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
	bound := make(map[string][]clauses.Clause)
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
