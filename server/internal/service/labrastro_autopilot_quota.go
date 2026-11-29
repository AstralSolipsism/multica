package service

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// errRunAlreadyTerminal: another syncer won the first-terminal race — the
// terminal query's non-terminal guard updated zero rows (OL-25 repair
// contract §3, review R6). Callers must treat this as an idempotent no-op:
// no run-done republish, no analytics, no quota settlement. Real database
// errors stay errors.
var errRunAlreadyTerminal = errors.New("autopilot run already terminal")

// settleAutopilotRunTerminal runs the guarded terminal write and translates
// the lost race into errRunAlreadyTerminal, re-fetching the current row so
// callers that only log can do so without a second query.
func (s *AutopilotService) settleAutopilotRunTerminal(ctx context.Context, params db.UpdateAutopilotRunTerminalWithQuotaParams) (db.AutopilotRun, error) {
	row, err := s.Queries.UpdateAutopilotRunTerminalWithQuota(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		current, fetchErr := s.Queries.GetAutopilotRun(ctx, params.RunID)
		if fetchErr != nil {
			return db.AutopilotRun{}, fmt.Errorf("%w (and current row unavailable: %v)", errRunAlreadyTerminal, fetchErr)
		}
		return autopilotRunFromTerminalRow(db.UpdateAutopilotRunTerminalWithQuotaRow(current)), errRunAlreadyTerminal
	}
	return autopilotRunFromTerminalRow(row), err
}
