package handler

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// The binding is read under the delivery lock. Keep the directory budget
// adjustable until then without reloading pages or caching an agent identity.
type engineeringClaim struct {
	contractProjectID pgtype.UUID
	renderEngineering func(maintainer string) string
}

// The directory is optional. Bound clauses are delivered separately after
// the run's principals and resume source are known.
func (h *Handler) appendEngineeringProjectDescription(ctx context.Context, workspaceID, projectID, issueID pgtype.UUID, out *claimProjectContext) {
	config, err := h.Queries.LabrastroGetEngineering(ctx, db.LabrastroGetEngineeringParams{WorkspaceID: workspaceID, ProjectID: projectID})
	if err != nil || !config.Enabled {
		return
	}
	out.contractProjectID = projectID
	var stages []engineeringStage
	if err := json.Unmarshal(config.Stages, &stages); err != nil {
		return
	}
	pages, err := h.Queries.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: workspaceID, ProjectID: projectID})
	if err != nil {
		return
	}
	state := engineeringState{q: h.Queries, project: db.Project{ID: projectID, WorkspaceID: workspaceID}}
	idx, err := state.cachedWikiIndex(ctx, pages)
	if err != nil {
		return
	}
	pid := uuidToString(projectID)

	bindings, err := h.Queries.LabrastroEngineeringMilestoneContext(ctx, db.LabrastroEngineeringMilestoneContextParams{WorkspaceID: workspaceID, ProjectID: projectID, IssueID: issueID})
	if err != nil {
		return
	}
	maxM := int64(bindings.MaxMilestone)
	var current, assigned engineeringStage
	for _, stage := range stages {
		maxM = max(maxM, stage.Stage)
		if stage.Stage == int64(config.CurrentStage) {
			current = stage
		}
		if stage.Stage == int64(bindings.IssueMilestone) {
			assigned = stage
		}
	}
	label := func(number int32, stage engineeringStage) string {
		name := fmt.Sprintf("M%d", number)
		if stage.Title != "" {
			name += " · " + engineeringContextText(stage.Title, 60)
		}
		return name
	}
	lines := []string{"### 工程管理"}
	switch {
	case maxM == 0:
		lines = append(lines, "交付里程碑：尚未划分（常驻基线模式）")
	case int64(config.CurrentStage) > maxM:
		lines = append(lines, fmt.Sprintf("交付里程碑：M1..M%d 已全部完成", maxM))
	default:
		line := "当前主攻里程碑：" + label(config.CurrentStage, current)
		if goal := engineeringContextText(current.Goal, 280); goal != "" {
			line += "；目标：" + goal
		}
		lines = append(lines, line)
	}
	if issueID.Valid && maxM > 0 {
		name := "未绑定"
		if bindings.IssueMilestone > 0 {
			name = label(bindings.IssueMilestone, assigned)
		}
		lines = append(lines, "本单归属里程碑："+name)
	}
	if mode := engineeringContextText(config.ModeSummary, 280); mode != "" {
		lines = append(lines, "推进方针："+mode)
	}

	visible := 0
	for _, p := range pages {
		if !p.ArchivedAt.Valid {
			visible++
		}
	}
	type treeLine struct {
		text  string
		depth int
	}
	var walk func(page db.ProjectBaselinePage, depth int)
	var flat []treeLine
	walk = func(page db.ProjectBaselinePage, depth int) {
		if depth > engineering.MaxWikiDepth {
			return
		}
		line := fmt.Sprintf("%s %s v%d", page.Slug, engineeringContextText(page.Title, 60), page.LastRevisionNumber)
		if depth == 1 {
			headings := idx.SectionsForSlug(page.Slug)
			var titles []string
			for _, heading := range headings {
				if heading.Title != "" && heading.Level <= 2 {
					titles = append(titles, heading.Title)
				}
			}
			if outline := engineeringContextText(strings.Join(titles, "；"), 120); outline != "" {
				line += "：" + outline
			}
		}
		flat = append(flat, treeLine{line, depth})
		var children []db.ProjectBaselinePage
		for _, other := range pages {
			if !other.ArchivedAt.Valid && other.ParentID == page.ID {
				children = append(children, other)
			}
		}
		slices.SortFunc(children, func(a, b db.ProjectBaselinePage) int { return cmp.Compare(a.Position, b.Position) })
		for _, child := range children {
			walk(child, depth+1)
		}
	}
	roots := []db.ProjectBaselinePage{}
	for _, p := range pages {
		if !p.ArchivedAt.Valid && !p.ParentID.Valid {
			roots = append(roots, p)
		}
	}
	slices.SortFunc(roots, func(a, b db.ProjectBaselinePage) int { return cmp.Compare(a.Position, b.Position) })
	for _, root := range roots {
		walk(root, 1)
	}

	overflow := func(rest int) string {
		return fmt.Sprintf("- 另有 %d 页，用 `multica project baseline map %s` 查看", rest, pid)
	}
	tail := []string{
		fmt.Sprintf("已启用工程管理（Project ID: %s）。读：`multica project baseline map %s [--page <slug>]` 概览，`multica project baseline get %s --page <slug> [--section \"<小节>\"]` 精读（整页加 `--output markdown`）；改契约前后用 `multica project baseline impact %s --page <slug> [--section \"<小节>\"]` 查 1～2 跳影响面。", pid, pid, pid, pid),
		fmt.Sprintf("写（人机同权直写，带所读修订号）：`multica project baseline write %s --page <slug> [--section \"<小节>\"] --content-file <文件> --base <N> [--summary \"…\"] [--source-issue <Issue>]`；退出码 3 为冲突，重读后合并。", pid),
		"规格、架构与工程基线维护在 multica project baseline Wiki（排版语法与导入导出见 multica-platform 的 references/project-baseline.md）；multica doc 仅存跨项目便签、共享台账与临时记录。",
		"已绑定 strixnova-* 工程 skill 时按对应规程调用。",
	}
	if issueID.Valid && visible > 0 {
		tail = append(tail, fmt.Sprintf("送审后用 `multica issue boundary-check get %s` 核对当前 PR 的边界报告、补跑指引和可能漏绑的条款。候选仅供判断适用性。依据不足时，先自行调查对应提交的项目清单、导入解析结果和 C4 归属，用 `--changed-files` 补证重跑。仍无法确定就如实报告覆盖缺口，沿用项目放行策略，无需仅为此请示。", issueID))
	}
	if len(flat) == 0 || maxM == 0 {
		tail = append(tail, fmt.Sprintf("可按需用 `multica project engineering set %[1]s` 拟定推进方针与里程碑、`multica project engineering milestone set %[1]s` 绑定任务，并用 `multica project baseline create %[1]s` 建基线页。", pid))
	}
	prefix := out.Description
	if prefix != "" {
		prefix += "\n\n"
	}
	describe := func(maintainer string) string {
		heading := slices.Clip(lines)
		if maintainer != "" {
			heading = append(heading, maintainer)
		}
		directory := []string{fmt.Sprintf("基线 Wiki 目录（共 %d 页；slug 标题 vN）：", visible)}
		if len(flat) == 0 {
			directory[0] = "当前 Wiki 尚无页面"
		}
		remaining := engineeringContextBudget - engineeringContextRunes(heading) - engineeringContextRunes(directory) - engineeringContextRunes(tail)
		listed := 0
		for i, item := range flat {
			// Depth beyond 3 never lists but must not stop the walk: later
			// roots still list, and deep pages only count toward the overflow.
			if item.depth > 3 {
				continue
			}
			line := "- " + strings.Repeat("  ", item.depth-1) + item.text
			if engineeringContextRunes([]string{line, overflow(len(flat) - i - 1)}) > remaining {
				break
			}
			remaining -= engineeringContextRunes([]string{line})
			directory = append(directory, line)
			listed++
		}
		if listed < len(flat) {
			directory = append(directory, overflow(len(flat)-listed))
		}
		return prefix + strings.Join(slices.Concat(heading, directory, tail), "\n")
	}
	out.Description = describe("")
	if !issueID.Valid {
		out.renderEngineering = describe
	}
}

// engineeringContextBudget bounds the claim summary in runes.
const engineeringContextBudget = 2000

// engineeringContextRunes counts lines as joined with newlines.
func engineeringContextRunes(lines []string) int {
	n := 0
	for _, line := range lines {
		n += utf8.RuneCountInString(line) + 1
	}
	return n
}

// Keep free-form configuration and headings on one bounded line per summary item.
func engineeringContextText(value string, limit int) string {
	value = strings.Join(strings.Fields(value), " ")
	if utf8.RuneCountInString(value) > limit {
		return string([]rune(value)[:limit-3]) + "..."
	}
	return value
}

// Both single and batch edits emit one issue:updated per changed issue.
// Prune synchronously so moving back cannot revive the old binding.
func (h *Handler) pruneMovedIssueMilestones(event events.Event) {
	fields, _ := event.Payload.(map[string]any)
	if fields["project_changed"] != true {
		return
	}
	issue, ok := fields["issue"].(IssueResponse)
	if !ok {
		return
	}
	workspaceID, err := util.ParseUUID(event.WorkspaceID)
	if err != nil {
		return
	}
	issueID, err := util.ParseUUID(issue.ID)
	if err != nil {
		return
	}
	err = h.Queries.LabrastroPruneMismatchedEngineeringIssueMilestones(context.Background(), db.LabrastroPruneMismatchedEngineeringIssueMilestonesParams{
		WorkspaceID: workspaceID, IssueIds: []pgtype.UUID{issueID},
	})
	if err != nil {
		slog.Error("prune moved issue milestones", "issue_id", issue.ID, "err", err)
	}
}

func (h *Handler) RegisterLabrastroEngineeringRoutes(r chi.Router) {
	h.RegisterLabrastroIntentModelRoutes(r)
	h.RegisterLabrastroReleaseGateRoutes(r)
	h.RegisterLabrastroBaselineClauseRoutes(r)
	h.RegisterLabrastroC4CanvasRoutes(r)
	h.RegisterLabrastroC4ComponentRoutes(r)
	h.RegisterLabrastroTraceabilityRoutes(r)
	h.RegisterLabrastroImpactApplyRoutes(r)
	h.RegisterLabrastroImpactPreviewRoutes(r)
	h.RegisterLabrastroWikiAgentRoutes(r)
	h.RegisterLabrastroWikiCheckSummaryRoutes(r)
	h.RegisterLabrastroIntentCheckRoutes(r)
	if h.Bus != nil {
		h.Bus.Subscribe(protocol.EventIssueUpdated, h.pruneMovedIssueMilestones)
	}
	r.Get("/api/projects/{id}/engineering", h.LabrastroGetEngineering)
	r.Get("/api/projects/{id}/engineering/pending", h.LabrastroEngineeringPending)
	r.Get("/api/projects/{id}/engineering/issue-milestones", h.LabrastroListEngineeringIssueMilestones)
	r.Patch("/api/projects/{id}/engineering/issue-milestones", h.LabrastroPatchEngineeringIssueMilestones)
	r.Get("/api/projects/{id}/baseline/pages/{page}/threads", h.LabrastroWikiThreads)
	r.Post("/api/projects/{id}/baseline/pages/{page}/threads", h.LabrastroCreateWikiThread)
	r.Get("/api/projects/{id}/baseline/threads/{thread}", h.LabrastroWikiThread)
	r.Patch("/api/projects/{id}/baseline/threads/{thread}/issue", h.LabrastroBindWikiThreadIssue)
	r.Get("/api/projects/{id}/baseline/issue-threads", h.LabrastroWikiIssueThreads)
	r.Post("/api/projects/{id}/baseline/threads/{thread}/comments", h.LabrastroReplyWikiThread)
	r.Patch("/api/projects/{id}/baseline/comments/{comment}", h.LabrastroEditWikiComment)
	r.Delete("/api/projects/{id}/baseline/comments/{comment}", h.LabrastroDeleteWikiComment)
	r.Post("/api/projects/{id}/baseline/threads/{thread}/resolve", h.LabrastroResolveWikiThread)
	r.Get("/api/projects/{id}/baseline/tree", h.LabrastroWikiTree)
	r.Get("/api/projects/{id}/baseline/map", h.LabrastroWikiMap)
	r.Get("/api/projects/{id}/baseline/graph", h.LabrastroWikiGraph)
	r.Get("/api/projects/{id}/baseline/export.zip", h.LabrastroExportVault)
	r.Post("/api/projects/{id}/baseline/import", h.LabrastroImportVault)
	r.Get("/api/projects/{id}/baseline/impact", h.LabrastroWikiImpact)
	r.Post("/api/projects/{id}/baseline/pages", h.LabrastroCreateWikiPage)
	r.Get("/api/projects/{id}/baseline/pages/{page}", h.LabrastroReadWikiPage)
	r.Put("/api/projects/{id}/baseline/pages/{page}/content", h.LabrastroWriteWikiPageContent)
	r.Patch("/api/projects/{id}/baseline/pages/{page}", h.LabrastroPatchWikiPage)
	r.Post("/api/projects/{id}/baseline/pages/{page}/archive", h.LabrastroArchiveWikiPage)
	r.Post("/api/projects/{id}/baseline/pages/{page}/restore", h.LabrastroRestoreWikiPage)
	r.Get("/api/projects/{id}/baseline/pages/{page}/revisions", h.LabrastroWikiPageHistory)
	r.Get("/api/projects/{id}/baseline/pages/{page}/revisions/{n}", h.LabrastroWikiPageRevision)
	r.Get("/api/projects/{id}/baseline/pages/{page}/diff", h.LabrastroWikiPageDiff)
	r.Post("/api/projects/{id}/baseline/pages/{page}/rollback", h.LabrastroRollbackWikiPage)
	r.Get("/api/projects/{id}/baseline/pages/{page}/backlinks", h.LabrastroWikiPageBacklinks)
	r.Get("/api/projects/{id}/baseline/activity", h.LabrastroWikiActivity)
	r.Get("/api/projects/{id}/baseline/search", h.LabrastroWikiSearch)
	r.Patch("/api/projects/{id}/engineering", h.LabrastroPatchEngineering)
}

type engineeringError struct {
	status        int
	code, message string
}

func (e *engineeringError) Error() string { return e.code }
func baselineError(status int, code string) error {
	return &engineeringError{status, code, strings.ReplaceAll(code, "_", " ")}
}
func writeEngineeringError(w http.ResponseWriter, err error) {
	var e *engineeringError
	var invalid *engineering.Error
	switch {
	case errors.As(err, &e):
		writeErrorCode(w, e.status, e.code, e.message)
	case errors.As(err, &invalid):
		status := 422
		if invalid.Code == "baseline_section_not_found" {
			status = 404
		}
		if invalid.Code == "invalid_request" {
			status = 400
		}
		writeErrorCode(w, status, invalid.Code, "invalid baseline content")
	case errors.Is(err, pgx.ErrNoRows):
		writeErrorCode(w, 404, "not_found", "project or revision not found")
	default:
		writeErrorCode(w, 500, "engineering_failed", "project engineering operation failed")
	}
}

func decodeEngineering(w http.ResponseWriter, r *http.Request, out any) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<20))
	if err != nil || len(body) == 0 || body[0] != '{' {
		writeErrorCode(w, 400, "invalid_request", "expected one JSON object")
		return false
	}
	fields := json.NewDecoder(strings.NewReader(string(body)))
	fields.DisallowUnknownFields()
	if err := fields.Decode(out); err != nil {
		writeErrorCode(w, 400, "invalid_request", "invalid request body")
		return false
	}
	if fields.Decode(new(any)) != io.EOF {
		writeErrorCode(w, 400, "invalid_request", "expected one JSON object")
		return false
	}
	return true
}

type baselineActor struct {
	kind, credential string
	id, task         pgtype.UUID
}

func engineeringActor(r *http.Request) (baselineActor, error) {
	denied := baselineError(403, "baseline_credential_denied")
	identity, hasIdentity := auth.IdentityFromContext(r.Context())
	source := r.Header.Get("X-Actor-Source")
	if isMachineCredentialActor(r) {
		if source != "task_token" || !hasIdentity || identity.CredentialKind != "task" || identity.WorkspaceID != r.Header.Get("X-Workspace-ID") {
			return baselineActor{}, denied
		}
		agent, err := util.ParseUUID(identity.AgentID)
		if err != nil {
			return baselineActor{}, denied
		}
		task, err := util.ParseUUID(identity.TaskID)
		if err != nil {
			return baselineActor{}, denied
		}
		return baselineActor{"agent", "agent_task", agent, task}, nil
	}
	if source != "" {
		return baselineActor{}, denied
	}
	user, err := util.ParseUUID(r.Header.Get("X-User-ID"))
	if err != nil {
		return baselineActor{}, denied
	}
	credential := "session"
	if hasIdentity {
		if identity.CredentialKind != "pat" || identity.UserID != r.Header.Get("X-User-ID") {
			return baselineActor{}, denied
		}
		credential = "pat"
	}
	return baselineActor{"member", credential, user, pgtype.UUID{}}, nil
}

// engineeringState is the access-checked project context of one engineering
// request. A write opens a transaction that holds the workspace, project and
// member locks until its commit; a read takes no locks and runs on h.Queries,
// so a slow reader never holds up a wiki write or a project edit.
type engineeringState struct {
	clauseWrite   clauseWriteOptions
	tx            pgx.Tx
	q             *db.Queries
	project       db.Project
	member        db.Member
	deciderID     pgtype.UUID
	config        db.ProjectEngineering
	issuePrefix   string
	workspaceSlug string
}

func (h *Handler) engineeringState(w http.ResponseWriter, r *http.Request, write bool) (*engineeringState, bool) {
	return h.engineeringStateWithAccess(w, r, write, nil)
}

// A bulk import locks all permission-bearing principals together after the
// project lock. Other callers retain the existing single-member check.
func (h *Handler) engineeringStateWithAccess(w http.ResponseWriter, r *http.Request, write bool, lockAccess func(*db.Queries, db.Project) error) (*engineeringState, bool) {
	project, ok := h.loadProjectForResource(w, r, chi.URLParam(r, "id"))
	if !ok {
		return nil, false
	}
	member, ok := h.requireWorkspaceMember(w, r, uuidToString(project.WorkspaceID), "project not found")
	if !ok {
		return nil, false
	}
	s := &engineeringState{q: h.Queries, project: project, member: member}
	if write {
		tx, err := h.TxStarter.Begin(r.Context())
		if err != nil {
			writeEngineeringError(w, err)
			return nil, false
		}
		q := h.Queries.WithTx(tx)
		s.tx, s.q = tx, q
		// Hold the workspace lifetime before the project lock, matching teardown.
		// The project lock also protects the missing-config/missing-doc first-write case.
		if _, err = q.LockWorkspaceForChatSessionCreate(r.Context(), project.WorkspaceID); err != nil {
			return s.fail(w, r, err)
		}
		if s.project, err = q.LabrastroLockEngineeringProject(r.Context(), db.LabrastroLockEngineeringProjectParams{WorkspaceID: project.WorkspaceID, ID: project.ID}); err != nil {
			return s.fail(w, r, err)
		}
		if lockAccess != nil {
			err = lockAccess(q, s.project)
		} else {
			s.member, err = q.LabrastroLockEngineeringMember(r.Context(), db.LabrastroLockEngineeringMemberParams{WorkspaceID: project.WorkspaceID, UserID: member.UserID})
		}
		if err != nil {
			return s.fail(w, r, err)
		}
		return s.loadEngineeringConfig(w, r, q)
	}
	return s.loadEngineeringConfig(w, r, h.Queries)
}

func (s *engineeringState) loadEngineeringConfig(w http.ResponseWriter, r *http.Request, q *db.Queries) (*engineeringState, bool) {
	project := s.project
	workspace, err := q.GetWorkspace(r.Context(), project.WorkspaceID)
	if err != nil {
		return s.fail(w, r, err)
	}
	s.issuePrefix = issuePrefixForWorkspace(workspace)
	s.workspaceSlug = workspace.Slug
	s.config, err = engineeringConfig(r.Context(), q, project.WorkspaceID, project.ID)
	if err != nil {
		return s.fail(w, r, err)
	}
	if s.deciderID, err = s.projectDeciderID(r.Context(), q); err != nil {
		return s.fail(w, r, err)
	}
	return s, true
}

func engineeringConfig(ctx context.Context, q *db.Queries, ws, project pgtype.UUID) (db.ProjectEngineering, error) {
	config, err := q.LabrastroGetEngineering(ctx, db.LabrastroGetEngineeringParams{WorkspaceID: ws, ProjectID: project})
	if errors.Is(err, pgx.ErrNoRows) {
		config = db.ProjectEngineering{WorkspaceID: ws, ProjectID: project, CurrentStage: 1, Stages: []byte("[]")}
		err = nil
	}
	// Keep the legacy wire field empty, including on reads of old projects.
	config.DeciderMemberIds = []pgtype.UUID{}
	return config, err
}

func requireEngineering(ctx context.Context, q *db.Queries, ws, project pgtype.UUID) error {
	config, err := engineeringConfig(ctx, q, ws, project)
	if err == nil && !config.Enabled {
		return baselineError(409, "engineering_disabled")
	}
	return err
}

// fail answers a setup error and rolls back the transaction, if one is open.
func (s *engineeringState) fail(w http.ResponseWriter, r *http.Request, err error) (*engineeringState, bool) {
	if s.tx != nil {
		s.tx.Rollback(r.Context())
	}
	writeEngineeringError(w, err)
	return nil, false
}

func (s *engineeringState) isDecider() bool {
	return s.memberDecider(s.member)
}

func memberIsEngineeringDecider(member db.Member, deciderID pgtype.UUID) bool {
	return member.Role == "owner" || roleAllowed(member.Role, "admin", "member") && member.UserID == deciderID
}

func (s *engineeringState) memberDecider(member db.Member) bool {
	return memberIsEngineeringDecider(member, s.deciderID)
}

func projectHumanCreatorWith(project db.Project, lookupAgent func(pgtype.UUID) (db.Agent, bool, error)) (pgtype.UUID, error) {
	switch project.CreatorType.String {
	case "member":
		return project.CreatorID, nil
	case "agent":
		agent, ok, err := lookupAgent(project.CreatorID)
		if err != nil {
			return pgtype.UUID{}, err
		}
		if ok && agent.WorkspaceID == project.WorkspaceID {
			return agent.OwnerID, nil
		}
	}
	return pgtype.UUID{}, nil
}

func projectHumanCreator(ctx context.Context, q *db.Queries, project db.Project) (pgtype.UUID, error) {
	return projectHumanCreatorWith(project, func(id pgtype.UUID) (db.Agent, bool, error) {
		agent, err := q.GetAgent(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return db.Agent{}, false, nil
		}
		return agent, err == nil, err
	})
}

func projectDeciderIDWith(
	project db.Project,
	lookupMember func(pgtype.UUID) (db.Member, bool, error),
	lookupAgent func(pgtype.UUID) (db.Agent, bool, error),
) (pgtype.UUID, error) {
	if project.LeadType.String == "member" && project.LeadID.Valid {
		lead, ok, err := lookupMember(project.LeadID)
		if err != nil {
			return pgtype.UUID{}, err
		}
		if ok && roleAllowed(lead.Role, "owner", "admin", "member") {
			return lead.UserID, nil
		}
	}
	return projectHumanCreatorWith(project, lookupAgent)
}

// Resolve the designated human once per request. The caller or mention query
// checks current workspace membership for the creator as well.
func (s *engineeringState) projectDeciderID(ctx context.Context, q *db.Queries) (pgtype.UUID, error) {
	p := s.project
	return projectDeciderIDWith(
		p,
		func(id pgtype.UUID) (db.Member, bool, error) {
			if s.member.UserID == id {
				return s.member, true, nil
			}
			lead, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{WorkspaceID: p.WorkspaceID, UserID: id})
			if errors.Is(err, pgx.ErrNoRows) {
				return db.Member{}, false, nil
			}
			return lead, err == nil, err
		},
		func(id pgtype.UUID) (db.Agent, bool, error) {
			agent, err := q.GetAgent(ctx, id)
			if errors.Is(err, pgx.ErrNoRows) {
				return db.Agent{}, false, nil
			}
			return agent, err == nil, err
		},
	)
}

// The project row is locked against concurrent lead changes and enablement.
// Creators retain the right to transfer leadership even after delegation.
func checkEngineeringLeadChange(r *http.Request, q *db.Queries, project db.Project) error {
	ctx := r.Context()
	cfg, err := engineeringConfig(ctx, q, project.WorkspaceID, project.ID)
	if err != nil || !cfg.Enabled {
		return err
	}
	actor, err := engineeringActor(r)
	if err != nil || actor.kind != "member" {
		return baselineError(403, "engineering_not_decider")
	}
	member, err := q.LabrastroLockEngineeringMember(ctx, db.LabrastroLockEngineeringMemberParams{WorkspaceID: project.WorkspaceID, UserID: actor.id})
	if err != nil {
		return err
	}
	if !roleAllowed(member.Role, "owner", "admin", "member") {
		return baselineError(403, "engineering_not_decider")
	}
	if member.Role == "owner" || project.LeadType.String == "member" && project.LeadID == member.UserID {
		return nil
	}
	creator, err := projectHumanCreator(ctx, q, project)
	if err != nil {
		return err
	}
	if creator != member.UserID {
		return baselineError(403, "engineering_not_decider")
	}
	return nil
}

func (h *Handler) LabrastroGetEngineering(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	issueMilestones := map[string]int32{}
	if s.config.Enabled {
		rows, err := s.q.LabrastroListEngineeringIssueMilestones(r.Context(), db.LabrastroListEngineeringIssueMilestonesParams{
			WorkspaceID: s.project.WorkspaceID,
			ProjectID:   s.project.ID,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		for _, row := range rows {
			issueMilestones[uuidToString(row.IssueID)] = row.Milestone
		}
	}
	writeJSON(w, 200, map[string]any{
		"engineering":      engineeringConfigResponse{s.config, json.RawMessage(s.config.Stages)},
		"issue_milestones": issueMilestones,
	})
}

type engineeringIssueMilestoneItem struct {
	IssueID    string `json:"issue_id"`
	Identifier string `json:"identifier"`
	Title      string `json:"title"`
	Status     string `json:"status"`
	Milestone  int32  `json:"milestone"`
}

func (h *Handler) LabrastroListEngineeringIssueMilestones(w http.ResponseWriter, r *http.Request) {
	var milestoneFilter int32
	if raw := strings.TrimSpace(r.URL.Query().Get("milestone")); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || n < 1 {
			writeErrorCode(w, 400, "invalid_request", "milestone must be a positive integer")
			return
		}
		milestoneFilter = int32(n)
	}
	var issueFilter pgtype.UUID
	if raw := strings.TrimSpace(r.URL.Query().Get("issue_id")); raw != "" {
		uid, err := util.ParseUUID(raw)
		if err != nil {
			writeErrorCode(w, 400, "invalid_request", "issue_id must be a valid UUID")
			return
		}
		issueFilter = uid
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	items := []engineeringIssueMilestoneItem{}
	if s.config.Enabled {
		rows, err := s.q.LabrastroListEngineeringIssueMilestones(r.Context(), db.LabrastroListEngineeringIssueMilestonesParams{
			WorkspaceID: s.project.WorkspaceID,
			ProjectID:   s.project.ID,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		for _, row := range rows {
			if milestoneFilter > 0 && row.Milestone != milestoneFilter {
				continue
			}
			if issueFilter.Valid && row.IssueID != issueFilter {
				continue
			}
			items = append(items, engineeringIssueMilestoneItem{
				IssueID:    uuidToString(row.IssueID),
				Identifier: fmt.Sprintf("%s-%d", s.issuePrefix, row.Number),
				Title:      row.Title,
				Status:     row.Status,
				Milestone:  row.Milestone,
			})
		}
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

type patchEngineeringIssueMilestonesRequest struct {
	IssueIDs  []string        `json:"issue_ids"`
	Milestone json.RawMessage `json:"milestone"`
}

func (h *Handler) LabrastroPatchEngineeringIssueMilestones(w http.ResponseWriter, r *http.Request) {
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var req patchEngineeringIssueMilestonesRequest
	if !decodeEngineering(w, r, &req) {
		return
	}
	if len(req.IssueIDs) == 0 {
		writeErrorCode(w, 400, "invalid_request", "issue_ids must contain at least one issue ID")
		return
	}
	seen := make(map[pgtype.UUID]bool, len(req.IssueIDs))
	uniqueUUIDs := make([]pgtype.UUID, 0, len(req.IssueIDs))
	uniqueIDs := make([]string, 0, len(req.IssueIDs))
	for _, rawID := range req.IssueIDs {
		uid, err := util.ParseUUID(rawID)
		if err != nil {
			writeErrorCode(w, 400, "invalid_request", "invalid issue_ids")
			return
		}
		if seen[uid] {
			continue
		}
		seen[uid] = true
		uniqueUUIDs = append(uniqueUUIDs, uid)
		uniqueIDs = append(uniqueIDs, uuidToString(uid))
	}
	if len(uniqueUUIDs) > 100 {
		writeErrorCode(w, 422, "invalid_request", "issue_ids must contain at most 100 unique entries")
		return
	}
	trimmedMilestone := bytes.TrimSpace(req.Milestone)
	if len(trimmedMilestone) == 0 {
		writeErrorCode(w, 400, "invalid_request", "milestone is required")
		return
	}
	var milestone *int32
	if string(trimmedMilestone) != "null" {
		var n int32
		if json.Unmarshal(trimmedMilestone, &n) != nil || n < 1 {
			writeErrorCode(w, 422, "invalid_request", "milestone must be a positive integer or null")
			return
		}
		milestone = &n
	}
	s, ok := h.engineeringState(w, r, true)
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	count, err := s.q.LabrastroCountProjectIssuesByIDs(r.Context(), db.LabrastroCountProjectIssuesByIDsParams{
		WorkspaceID: s.project.WorkspaceID,
		ProjectID:   s.project.ID,
		IssueIds:    uniqueUUIDs,
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if int(count) != len(uniqueUUIDs) {
		writeErrorCode(w, 422, "engineering_issue_project_mismatch", "issue must belong to this project")
		return
	}
	if err := s.q.LabrastroPruneMismatchedEngineeringIssueMilestones(r.Context(), db.LabrastroPruneMismatchedEngineeringIssueMilestonesParams{WorkspaceID: s.project.WorkspaceID, IssueIds: uniqueUUIDs}); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if milestone == nil {
		err = s.q.LabrastroDeleteEngineeringIssueMilestones(r.Context(), db.LabrastroDeleteEngineeringIssueMilestonesParams{
			WorkspaceID: s.project.WorkspaceID,
			ProjectID:   s.project.ID,
			IssueIds:    uniqueUUIDs,
		})
	} else {
		err = s.q.LabrastroUpsertEngineeringIssueMilestones(r.Context(), db.LabrastroUpsertEngineeringIssueMilestonesParams{
			WorkspaceID: s.project.WorkspaceID,
			ProjectID:   s.project.ID,
			Milestone:   *milestone,
			IssueIds:    uniqueUUIDs,
		})
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	h.publish(protocol.EventProjectEngineeringUpdated, uuidToString(s.project.WorkspaceID), actor.kind, uuidToString(actor.id), map[string]any{"project_id": uuidToString(s.project.ID)})
	writeJSON(w, 200, map[string]any{
		"issue_ids": uniqueIDs,
		"milestone": milestone,
		"updated":   len(uniqueUUIDs),
	})
}

type engineeringConfigResponse struct {
	db.ProjectEngineering
	Stages json.RawMessage `json:"stages"`
}

type engineeringStage struct {
	Stage int64  `json:"stage"`
	Title string `json:"title"`
	Goal  string `json:"goal"`
}

type patchEngineeringRequest struct {
	Stages *[]struct {
		Stage json.RawMessage `json:"stage"`
		Title json.RawMessage `json:"title"`
		Goal  json.RawMessage `json:"goal"`
	} `json:"stages"`
	Enabled        *bool           `json:"enabled"`
	CurrentStage   *int32          `json:"current_stage"`
	ModeSummary    *string         `json:"mode_summary"`
	LegacyDeciders json.RawMessage `json:"decider_member_ids"` // Accepted from older clients, never applied.
}

func (h *Handler) LabrastroPatchEngineering(w http.ResponseWriter, r *http.Request) {
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var req patchEngineeringRequest
	if !decodeEngineering(w, r, &req) {
		return
	}
	s, ok := h.engineeringState(w, r, true)
	if !ok {
		return
	}
	defer s.tx.Rollback(r.Context())
	if actor.kind == "agent" {
		if req.Enabled != nil || req.LegacyDeciders != nil || req.CurrentStage != nil && *req.CurrentStage != s.config.CurrentStage {
			writeEngineeringError(w, baselineError(403, "engineering_not_decider"))
			return
		}
		if err := s.wikiRequireEnabled(); err != nil {
			writeEngineeringError(w, err)
			return
		}
	} else if !s.isDecider() {
		writeEngineeringError(w, baselineError(403, "engineering_not_decider"))
		return
	}
	if req.CurrentStage != nil && *req.CurrentStage < 1 || req.ModeSummary != nil && utf8.RuneCountInString(*req.ModeSummary) > 280 {
		writeErrorCode(w, 422, "invalid_request", "invalid engineering configuration")
		return
	}
	var stages []byte
	if req.Stages != nil {
		normalized := make([]engineeringStage, 0, len(*req.Stages))
		seen := map[int64]bool{}
		if len(*req.Stages) > 50 {
			writeErrorCode(w, 422, "invalid_request", "stages must contain at most 50 entries")
			return
		}
		for _, item := range *req.Stages {
			var stage int64
			var title, goal string
			if json.Unmarshal(item.Stage, &stage) != nil || json.Unmarshal(item.Title, &title) != nil ||
				len(item.Goal) > 0 && (string(item.Goal) == "null" || json.Unmarshal(item.Goal, &goal) != nil) ||
				strings.ContainsAny(title+goal, "\r\n\x00") {
				writeErrorCode(w, 422, "invalid_request", "invalid stage number, title or goal")
				return
			}
			title, goal = strings.TrimSpace(title), strings.TrimSpace(goal)
			if stage < 1 || seen[stage] ||
				utf8.RuneCountInString(title) < 1 || utf8.RuneCountInString(title) > 60 || utf8.RuneCountInString(goal) > 280 {
				writeErrorCode(w, 422, "invalid_request", "invalid stage number, title or goal")
				return
			}
			seen[stage] = true
			normalized = append(normalized, engineeringStage{stage, title, goal})
		}
		slices.SortFunc(normalized, func(a, b engineeringStage) int { return cmp.Compare(a.Stage, b.Stage) })
		stages, _ = json.Marshal(normalized)
	}
	config := s.config
	if stages != nil {
		config.Stages = stages
	}
	if req.Enabled != nil {
		config.Enabled = *req.Enabled
	}
	if req.CurrentStage != nil {
		config.CurrentStage = *req.CurrentStage
	} else if req.Stages != nil && len(*req.Stages) == 0 {
		bindings, err := s.q.LabrastroEngineeringMilestoneContext(r.Context(), db.LabrastroEngineeringMilestoneContextParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if bindings.MaxMilestone == 0 {
			config.CurrentStage = 1
		}
	}
	if req.ModeSummary != nil {
		config.ModeSummary = *req.ModeSummary
	}
	var cancelled []db.AgentTaskQueue
	if s.config.Enabled && !config.Enabled {
		cancelled, err = s.stopEngineering(r.Context())
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	s.config, err = s.q.LabrastroPutEngineering(r.Context(), db.LabrastroPutEngineeringParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, Enabled: config.Enabled, CurrentStage: config.CurrentStage, ModeSummary: config.ModeSummary, DeciderMemberIds: config.DeciderMemberIds, UpdatedByType: actor.kind, UpdatedByID: actor.id, Stages: config.Stages})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err = s.tx.Commit(r.Context()); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if len(cancelled) > 0 {
		h.TaskService.BroadcastCancelledTasks(r.Context(), s.project.WorkspaceID.String(), cancelled)
	}
	h.publish(protocol.EventProjectEngineeringUpdated, uuidToString(s.project.WorkspaceID), actor.kind, uuidToString(actor.id), map[string]any{"project_id": uuidToString(s.project.ID)})
	writeJSON(w, 200, map[string]any{"engineering": engineeringConfigResponse{s.config, json.RawMessage(s.config.Stages)}})
}

func (h *Handler) wikiChanged(s *engineeringState, a baselineActor, page db.ProjectBaselinePage, change string, number int32) {
	h.intentProjectChanged(context.Background(), s.project.WorkspaceID, s.project.ID)
	h.publish(protocol.EventProjectBaselineChanged, uuidToString(s.project.WorkspaceID), a.kind, uuidToString(a.id), map[string]any{
		"project_id": uuidToString(s.project.ID), "page_id": uuidToString(page.ID), "slug": page.Slug, "change": change, "revision_number": number,
	})
}

func deleteWorkspaceEngineeringAndProjects(ctx context.Context, q *db.Queries, workspace pgtype.UUID) error {
	if err := q.DeleteIntentChecks(ctx, db.DeleteIntentChecksParams{WorkspaceID: workspace}); err != nil {
		return err
	}
	if err := q.DeleteImpactActionsForWorkspace(ctx, workspace); err != nil {
		return err
	}
	if err := q.DeleteReleaseGatesForWorkspace(ctx, workspace); err != nil {
		return err
	}
	if err := q.DeleteReviewVerdictsForWorkspace(ctx, workspace); err != nil {
		return err
	}
	if err := q.DeleteWikiAgents(ctx, db.DeleteWikiAgentsParams{WorkspaceID: workspace}); err != nil {
		return err
	}
	if err := q.DeleteContractAssembliesForWorkspace(ctx, workspace); err != nil {
		return err
	}
	if err := q.DeleteWorkspacePRBoundaryChecks(ctx, workspace); err != nil {
		return err
	}
	if err := q.LabrastroDeleteWorkspaceEngineering(ctx, workspace); err != nil {
		return err
	}
	return q.DeleteWorkspaceRuntimesAndProjects(ctx, workspace)
}

func deleteProjectEngineering(ctx context.Context, q *db.Queries, workspaceID, projectID pgtype.UUID) error {
	if err := q.DeleteIntentChecks(ctx, db.DeleteIntentChecksParams{WorkspaceID: workspaceID, ProjectID: projectID}); err != nil {
		return err
	}
	if err := q.DeleteReleaseGatesForProject(ctx, db.DeleteReleaseGatesForProjectParams{WorkspaceID: workspaceID, ProjectID: projectID}); err != nil {
		return err
	}
	if err := q.DeleteReviewVerdictsForProject(ctx, db.DeleteReviewVerdictsForProjectParams{WorkspaceID: workspaceID, ProjectID: projectID}); err != nil {
		return err
	}
	if err := deleteProjectWikiAgent(ctx, q, workspaceID, projectID); err != nil {
		return err
	}
	if err := q.DeleteContractAssembliesForProject(ctx, db.DeleteContractAssembliesForProjectParams{WorkspaceID: workspaceID, IssueProjectID: projectID}); err != nil {
		return err
	}
	if err := q.DeleteProjectPRBoundaryChecks(ctx, db.DeleteProjectPRBoundaryChecksParams{WorkspaceID: workspaceID, ProjectID: projectID}); err != nil {
		return err
	}
	// Deleting the bindings waits for any cross-project apply holding them.
	// A separate statement then sees those transactions' committed receipts.
	if err := q.LabrastroDeleteProjectEngineering(ctx, db.LabrastroDeleteProjectEngineeringParams{WorkspaceID: workspaceID, ProjectID: projectID}); err != nil {
		return err
	}
	return q.DeleteImpactActionsForProject(ctx, db.DeleteImpactActionsForProjectParams{WorkspaceID: workspaceID, ProjectID: projectID})
}

func engineeringPendingPredicate(terminal string) string {
	return fmt.Sprintf(`(i.status = 'blocked' OR (i.status <> ALL(%s::text[]) AND EXISTS (
		SELECT 1 FROM comment c WHERE c.workspace_id = i.workspace_id AND c.issue_id = i.id
		AND c.deleted_at IS NULL AND c.question IS NOT NULL AND c.question_answered_at IS NULL
	)))`, terminal)
}

type engineeringPendingIssue struct {
	wikiRelatedIssue
	ParentIssueID *string        `json:"parent_issue_id"`
	Comment       *TimelineEntry `json:"comment"`
	priority      int32
}

func (h *Handler) LabrastroEngineeringPending(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	issues := []engineeringPendingIssue{}
	if s.config.Enabled {
		var err error
		issues, err = h.engineeringPendingIssues(r, s)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	writeJSON(w, 200, map[string]any{"issues": issues})
}

func (h *Handler) engineeringPendingIssues(r *http.Request, s *engineeringState) ([]engineeringPendingIssue, error) {
	ctx, ws := r.Context(), s.project.WorkspaceID
	terminal, err := h.terminalIssueStatusKeys(ctx, ws)
	if err != nil {
		return nil, err
	}
	rows, err := h.DB.Query(ctx, `SELECT i.id, i.number, i.title, i.status, i.parent_issue_id
		FROM issue i WHERE i.workspace_id = $1 AND i.project_id = $2 AND `+engineeringPendingPredicate("$3")+`
		ORDER BY i.number`, ws, s.project.ID, terminal)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	issues := []engineeringPendingIssue{}
	ids := []pgtype.UUID{}
	positions := map[pgtype.UUID]int{}
	for rows.Next() {
		var id, parent pgtype.UUID
		var number int32
		item := engineeringPendingIssue{priority: 2}
		if err := rows.Scan(&id, &number, &item.Title, &item.Status, &parent); err != nil {
			return nil, err
		}
		item.ID, item.ParentIssueID = uuidToString(id), uuidToPtr(parent)
		item.Identifier = fmt.Sprintf("%s-%d", s.issuePrefix, number)
		positions[id] = len(issues)
		ids = append(ids, id)
		issues = append(issues, item)
	}
	if rows.Err() != nil || len(issues) == 0 {
		return issues, rows.Err()
	}
	var deciders []pgtype.UUID
	err = h.DB.QueryRow(ctx, `SELECT ARRAY(SELECT user_id FROM member
		WHERE workspace_id = $1 AND (role = 'owner' OR (user_id = $2 AND role IN ('admin', 'member'))))`,
		ws, s.deciderID).Scan(&deciders)
	if err != nil {
		return nil, err
	}
	mentions := make([]string, 0, len(deciders))
	for _, id := range deciders {
		mentions = append(mentions, "%mention://member/"+uuidToString(id)+"%")
	}
	picks, err := s.q.LabrastroEngineeringPendingComments(ctx, db.LabrastroEngineeringPendingCommentsParams{
		WorkspaceID: ws, ProjectID: s.project.ID, IssueIds: ids, Mentions: mentions,
	})
	if err != nil {
		return nil, err
	}
	comments := make([]db.Comment, len(picks))
	for i, pick := range picks {
		comments[i] = pick.Comment
	}
	entries := h.commentsToEntries(r, comments)
	h.hydrateTimelineMemberActors(ctx, entries)
	for i, pick := range picks {
		item := &issues[positions[pick.Comment.IssueID]]
		item.Comment, item.priority = &entries[i], pick.Priority
	}
	// A non-blocker needs a usable card even if the last question was
	// answered between the candidate read and the comment read.
	issues = slices.DeleteFunc(issues, func(item engineeringPendingIssue) bool {
		return item.Status != issuestatus.Blocked && (item.Comment == nil || item.Comment.Question == nil)
	})
	statuses := issuestatus.NewResolver(ws)
	for i, item := range issues {
		issues[i].StatusCategory = issuestatus.WireCategory(item.Status, statuses.Category(ctx, s.q, item.Status))
	}
	slices.SortStableFunc(issues, func(a, b engineeringPendingIssue) int { return cmp.Compare(a.priority, b.priority) })
	return issues, statuses.Err()
}
