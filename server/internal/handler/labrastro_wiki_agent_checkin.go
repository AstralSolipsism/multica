package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// WikiAgentChecks shares the Project check-in scheduler and chat retry chain.
// Reconcile persisted revisions and deliveries so an interrupted event handler
// cannot lose a change. Only the optional legacy inventory uses the user cadence.
type WikiAgentChecks struct{ *Handler }

func (job WikiAgentChecks) Tick(ctx context.Context) error {
	rows, err := job.Queries.DueWikiAgents(ctx)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = job.checkWikiAgent(ctx, row); err != nil {
			slog.Warn("wiki agent check failed", "project_id", row.ProjectID.String(), "error", err)
		}
	}
	return nil
}

func (h *Handler) checkWikiAgent(ctx context.Context, row db.DueWikiAgentsRow) (err error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return err
	}
	q := h.Queries.WithTx(tx)
	var c db.ProjectWikiAgentConfig
	defer func() {
		tx.Rollback(ctx)
		if err != nil && c.WikiAgentID.Valid {
			err = errors.Join(err, h.Queries.FailWikiScan(ctx, db.FailWikiScanParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, BindingEpoch: c.BindingEpoch}))
		}
	}()
	if _, err = q.LockWorkspaceForChatSessionCreate(ctx, row.WorkspaceID); err != nil {
		return err
	}
	p, err := q.LabrastroLockEngineeringProject(ctx, db.LabrastroLockEngineeringProjectParams{WorkspaceID: row.WorkspaceID, ID: row.ProjectID})
	if err != nil {
		return err
	}
	cfg, err := q.LabrastroGetEngineering(ctx, db.LabrastroGetEngineeringParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ID})
	if err != nil || !cfg.Enabled || p.ArchivedAt.Valid {
		return err
	}
	c, err = q.GetWikiAgent(ctx, db.GetWikiAgentParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ID})
	if err != nil || !c.WikiAgentID.Valid || c.Failures >= 3 || time.Now().Before(c.NextScanAt.Time) {
		return err
	}
	session, err := q.GetChatSession(ctx, c.ChatSessionID)
	if err != nil {
		return err
	}
	member, err := q.LabrastroLockEngineeringMember(ctx, db.LabrastroLockEngineeringMemberParams{WorkspaceID: p.WorkspaceID, UserID: session.CreatorID})
	if err != nil {
		return err
	}
	s := &engineeringState{tx: tx, q: q, project: p, member: member, config: cfg}
	hidden, err := h.wikiRequester(ctx, s, c, member.UserID)
	if err != nil {
		return err
	}
	progress := db.RecordWikiScanParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ID, CheckedEvents: c.CheckedEvents, CheckTaskID: c.CheckTaskID, Failures: c.Failures}
	var turn followup.WikiTurn
	if c.CheckTaskID.Valid {
		run, e := q.GetProjectCheckinRun(ctx, db.GetProjectCheckinRunParams{ChatSessionID: c.ChatSessionID, TaskID: c.CheckTaskID})
		if e != nil {
			return e
		}
		if err = json.Unmarshal(run.Context, &turn); err != nil {
			return err
		}
		switch run.Status {
		case "completed":
			progress.CheckTaskID = pgtype.UUID{}
			progress.Failures = 0
		case "failed", "cancelled":
			progress.Failures++
		default:
			// Preserve the cursor until the last attempt or its backoff settles.
			turn = followup.WikiTurn{}
		}
	}
	if !progress.CheckTaskID.Valid {
		progress.Scanned = true
		var previous []string
		if err = json.Unmarshal(c.CheckedEvents, &previous); err != nil {
			return err
		}
		previous = append(previous, turn.Events...)
		signals, e := s.wikiSignals(ctx, c, hidden, previous)
		if e != nil {
			return e
		}
		previous, turn = followup.ScreenWiki(previous, signals)
		progress.CheckedEvents, err = json.Marshal(previous)
		if err != nil {
			return err
		}
		progress.Failures = 0
	}
	var task db.AgentTaskQueue
	if len(turn.Sources) > 0 && progress.Failures < 3 {
		task, err = h.enqueueWikiTurn(ctx, s, c, member.UserID, turn, "")
		if err != nil {
			return err
		}
		progress.CheckTaskID = task.ID
	}
	if _, err = q.RecordWikiScan(ctx, progress); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if task.ID.Valid {
		h.TaskService.FinalizeAutomatedChatTurnEnqueue(ctx, task)
	}
	return nil
}

func (s *engineeringState) wikiSemanticSignals(ctx context.Context, c db.ProjectWikiAgentConfig, previous []string) ([]followup.WikiSignal, error) {
	revisions, err := s.q.WikiSemanticChanges(ctx, db.WikiSemanticChangesParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID})
	if err != nil {
		return nil, err
	}
	// Standalone pages have no clause ledger. Compare against the last scan,
	// since a formatting save can follow a real change between two scans.
	scanned := make(map[string]int32)
	for _, key := range previous {
		if ref, ok := strings.CutPrefix(key, "page:"); ok {
			id, number, _ := strings.Cut(ref, ":")
			n, err := strconv.ParseInt(number, 10, 32)
			if err != nil {
				return nil, err
			}
			scanned[id] = int32(n)
		}
	}
	var signals []followup.WikiSignal
	for _, v := range revisions {
		pageID := v.PageID.String()
		anchor := strings.TrimPrefix(v.ClauseKey, pageID+"#")
		source := fmt.Sprintf("%s@v%d", traceability.WikiRef(v.Slug, anchor), v.RevisionNumber)
		if anchor != "" {
			key := fmt.Sprintf("revision:%s:%t", v.ID.String(), v.Retired)
			signals = append(signals, followup.WikiSignal{Key: key, Source: source})
			continue
		}
		key := fmt.Sprintf("page:%s:%d", pageID, v.RevisionNumber)
		if last := scanned[pageID]; c.LastCheckedAt.Valid && last != v.RevisionNumber {
			var before db.ProjectBaselineRevision
			after, err := s.wikiRevisionByNumber(ctx, v.PageID, v.RevisionNumber)
			if err != nil {
				return nil, err
			}
			if last > 0 {
				before, err = s.wikiRevisionByNumber(ctx, v.PageID, last)
				if err != nil {
					return nil, err
				}
			}
			source, err = wikiPageSignal(ctx, source, before, after)
			if err != nil {
				return nil, err
			}
		}
		signals = append(signals, followup.WikiSignal{Key: key, Source: source})
	}
	return signals, nil
}

// Outside the clause ledger, use the same semantic model comparison as the
// preview. Layout-only edits and unchanged normalized text need no agent.
func wikiPageSignal(ctx context.Context, ref string, before, after db.ProjectBaselineRevision) (string, error) {
	page := db.ProjectBaselinePage{ID: after.PageID, Slug: after.Slug, LastRevisionNumber: after.RevisionNumber}
	from, err := wikiC4Model(ctx, page, before)
	if err != nil {
		return "", err
	}
	to, err := wikiC4Model(ctx, page, after)
	if err != nil {
		return "", err
	}
	if from.SHA != "" || to.SHA != "" {
		var diff traceability.ImpactPreviewResult
		if diff.CompareModel(from, to, traceability.ImpactSelection{}, false) {
			return ref + " · " + diff.Changes[0].Ref, nil
		}
		if len(to.Diagnostics) > 0 {
			return ref, nil
		}
		return "", nil
	}
	diff, err := engineering.Compute(before.ContentMarkdown, after.ContentMarkdown, before.RevisionNumber)
	if err != nil || len(diff.Added)+len(diff.Removed)+len(diff.Modified) == 0 {
		return "", err
	}
	return ref, nil
}

func (s *engineeringState) wikiSignals(ctx context.Context, c db.ProjectWikiAgentConfig, hidden projectaccess.Hidden, previous []string) ([]followup.WikiSignal, error) {
	signals, err := s.wikiSemanticSignals(ctx, c, previous)
	if err != nil {
		return nil, err
	}
	pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID})
	if err != nil {
		return nil, err
	}
	idx, err := s.cachedWikiIndex(ctx, pages)
	if err != nil {
		return nil, err
	}
	for _, page := range pages {
		if page.ArchivedAt.Valid {
			continue
		}
		for _, link := range idx.LinksFor(idx.PageIndex(page.Slug)) {
			if link.Kind == "page" && link.State != "resolved" {
				signals = append(signals, followup.WikiSignal{Key: "link:" + page.ID.String() + ":" + link.Raw, Source: fmt.Sprintf("%s@v%d → [[%s]]", page.Slug, page.LastRevisionNumber, link.Raw)})
			}
		}
	}
	done, err := issuestatus.ExpandCategories(ctx, s.q, c.WorkspaceID, []string{issuestatus.CategoryDone})
	if err != nil {
		return nil, err
	}
	deliveries, err := s.q.WikiDeliveries(ctx, db.WikiDeliveriesParams{WorkspaceID: c.WorkspaceID, TargetProjectID: c.ProjectID, HiddenIds: hidden.Param(), DoneKeys: done})
	if err != nil {
		return nil, err
	}
	for _, d := range deliveries {
		ref := fmt.Sprintf("%s#%s@v%d", d.Slug, strings.TrimPrefix(d.ClauseKey, d.PageID.String()+"#"), d.RevisionNumber)
		if d.IssueProjectID == c.ProjectID {
			ref += " · Issue " + d.IssueID.String()
			if d.PrID.Valid {
				ref += " · PR " + d.PrID.String()
			}
		}
		key := fmt.Sprintf("delivery:%s:%s:%s:%t", d.ID.String(), d.RevisionID.String(), uuidToString(d.PrID), slices.Contains(done, d.Status))
		signals = append(signals, followup.WikiSignal{Key: key, Source: ref})
	}
	if c.CheckinEnabled {
		if !time.Now().Before(c.CheckinDueAt.Time) {
			ids, err := s.q.WikiUnregisteredDeliveries(ctx, db.WikiUnregisteredDeliveriesParams{WorkspaceID: c.WorkspaceID, ProjectID: c.ProjectID, DoneKeys: done})
			if err != nil {
				return nil, err
			}
			for _, id := range ids {
				signals = append(signals, followup.WikiSignal{Key: "history:" + id.String(), Source: "Issue " + id.String()})
			}
		} else {
			for _, key := range previous {
				if strings.HasPrefix(key, "history:") {
					signals = append(signals, followup.WikiSignal{Key: key})
				}
			}
		}
	}
	return signals, nil
}
