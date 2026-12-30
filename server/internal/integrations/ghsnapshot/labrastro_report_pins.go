package ghsnapshot

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// A newer webhook or snapshot can retarget a PR without changing its head.
func (snap *PRSnapshot) olderRetarget(stored db.GetGitHubPRSnapshotForUpdateRow) bool {
	return stored.BaseSha != snap.BaseSHA && !snap.UpdatedAt.IsZero() && stored.PrUpdatedAt.Time.After(snap.UpdatedAt)
}

func (c CheckContext) testExecution() []byte {
	if c.execution == "" {
		return nil
	}
	return []byte(c.execution)
}

// One fetch may feed several workspaces. Keep their pins separate.
func (m *Manager) workspaceSnapshot(ctx context.Context, q *db.Queries, ws, pr pgtype.UUID, runs []db.ListGitHubPRCheckRunsForCompareRow, snap *PRSnapshot) (*PRSnapshot, error) {
	local := *snap
	local.Contexts = slices.Clone(snap.Contexts)
	if ok, err := m.pinReports(ctx, q, ws, pr, runs, &local); !ok || err != nil {
		return nil, err
	}
	return &local, nil
}

// Attempts order checks within a run, including retries with a new check ID.
func olderReport(next, old *clauses.TestRun) bool {
	if old.RunID != 0 && next.RunID == old.RunID {
		return next.Attempt < old.Attempt
	}
	return next.CheckID < old.CheckID
}

// First sight of a completed job never creates a pin. A pending attempt
// may freeze once. On completion only still-applicable pins survive.
func (m *Manager) pinReports(ctx context.Context, q *db.Queries, ws, pr pgtype.UUID, stored []db.ListGitHubPRCheckRunsForCompareRow, snap *PRSnapshot) (bool, error) {
	if m.TestPins == nil || !slices.ContainsFunc(snap.Contexts, func(c CheckContext) bool { return c.report != nil }) {
		return true, nil
	}
	pins, err := m.TestPins(ctx, q, ws, pr)
	if err != nil || len(pins) == 0 {
		return err == nil, err
	}
	// The locked PR row may still have the previous base.
	for i := range pins {
		pins[i].Base = snap.BaseSHA
	}
	for i, c := range snap.Contexts {
		if c.report == nil {
			continue
		}
		next := *c.report
		seen := false
		for _, row := range stored {
			if row.HeadSha != snap.HeadSHA || row.Execution == "" || row.Name != c.Name {
				continue
			}
			var old clauses.TestRun
			if err := json.Unmarshal([]byte(row.Execution), &old); err != nil {
				return false, err
			}
			// A failed check can remain beside its successor. Discard the
			// snapshot only if the same job has lost the newer result.
			if next.CheckID > 0 && olderReport(&next, &old) && !slices.ContainsFunc(snap.Contexts, func(other CheckContext) bool {
				if other.Name != c.Name {
					return false
				}
				if other.report == nil {
					// A previously unresolved check may now be known to be unrelated.
					return other.checkID == old.CheckID
				}
				return !olderReport(other.report, &old)
			}) {
				return false, nil
			}
			if old.CheckID != next.CheckID {
				continue
			}
			// A failed lookup knows only the check ID. Retain its frozen
			// identity for a retry, never its verdict, cases or report URL.
			if next.Reason == "report_unavailable" && next.RunID == 0 {
				next.RunID, next.Attempt = old.RunID, old.Attempt
			}
			if old.RunID == next.RunID && old.Attempt == next.Attempt && old.Commit != "" {
				if row.Status == "completed" && c.Status != "completed" {
					return false, nil
				}
				if next.Reason == "" && old.Commit != next.Commit {
					next.Reason = "unverified_checkout"
				}
				next.Commit = old.Commit
				next.FrozenAt, next.Pins = old.FrozenAt, old.Pins
				seen = true
			}
		}
		// Without configuration, only a known check can retain evidence.
		// Do not register every Actions job as a candidate during an outage.
		if !seen && next.Reason == "report_unavailable" && len(next.Jobs) == 0 {
			continue
		}
		capture := !seen && c.Status != "completed" && next.RunID > 0 && next.Commit != ""
		if capture {
			next.Pins = pins
			next.FrozenAt = m.now()
		} else if next.Reason == "" {
			next.Pins = slices.DeleteFunc(next.Pins, func(old clauses.TestPin) bool {
				return !slices.ContainsFunc(pins, old.Matches)
			})
		}
		if next.Reason == "" && len(next.Pins) == 0 {
			next.Reason = "missing_or_stale_scope"
		}
		raw, err := json.Marshal(next)
		if err != nil {
			return false, err
		}
		snap.Contexts[i].execution = string(raw)
	}
	return true, nil
}
