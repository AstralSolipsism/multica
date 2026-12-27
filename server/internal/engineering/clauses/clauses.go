// Package clauses models the lifecycle of a stable Wiki clause.
package clauses

import (
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

type Scope struct {
	Kind      string        `json:"kind"`
	Milestone string        `json:"milestone,omitempty"`
	IssueIDs  []pgtype.UUID `json:"issue_ids,omitempty"`
}

// NormalizeMilestone accepts both stored approval labels (M1) and the
// positive int32 milestone numbers used by project issue assignments.
func NormalizeMilestone(value string) string {
	n, err := strconv.ParseUint(strings.TrimPrefix(value, "M"), 10, 31)
	if err != nil || n == 0 {
		return ""
	}
	return strconv.FormatUint(n, 10)
}

func (s Scope) Applies(issue pgtype.UUID, milestone string, created, approved time.Time) bool {
	switch s.Kind {
	case "bound_issues":
		return issue.Valid && slices.Contains(s.IssueIDs, issue)
	case "milestone":
		m := NormalizeMilestone(milestone)
		return m != "" && m == NormalizeMilestone(s.Milestone)
	case "new_issues":
		return !approved.IsZero() && !created.Before(approved)
	}
	return false
}

// TargetApplies keeps previously effective pins readable. Only a pending
// version needs scope resolution. Drafts and withdrawn targets stay in history.
func TargetApplies(state string, raw []byte, issue pgtype.UUID, milestone string, created, approved time.Time) (bool, error) {
	switch state {
	case "effective", "superseded":
		return true, nil
	case "approved_pending":
		// A missing stored scope grants no issue access to a pending version.
		if raw == nil {
			return false, nil
		}
		var scope Scope
		if err := json.Unmarshal(raw, &scope); err != nil {
			return false, err
		}
		return scope.Applies(issue, milestone, created, approved), nil
	}
	return false, nil
}

type Heads struct {
	Effective string
	Pending   string
}

// Target resolves the contract before checking delivery. Completion may
// depend on accepting Pending, so it must never be a prerequisite here.
func (h Heads) Target(inScope bool) string {
	if inScope && h.Pending != "" {
		return h.Pending
	}
	return h.Effective
}

// Activate runs under the project lock. Only changes bindings targeting
// this pending version count towards completion.
func (h Heads) Activate(rule string, manualConfirmation bool, changes, done int) (Heads, error) {
	if h.Pending == "" {
		return h, errors.New("clause_no_pending_version")
	}
	switch rule {
	case "manual_decider":
		if !manualConfirmation {
			return h, errors.New("clause_confirmation_required")
		}
	case "on_bound_issues_done":
		if changes == 0 || done != changes {
			return h, errors.New("clause_changes_incomplete")
		}
	default:
		return h, errors.New("clause_unknown_activation_rule")
	}
	return Heads{Effective: h.Pending}, nil
}

type Edge struct {
	Relation string
	To       string
}

// Lineage takes resolved stable IDs. A missing successor is explicit, so
// consumers can distinguish deletion from an unchanged clause.
func Lineage(id string, moved, renamed bool, successors []string) ([]Edge, error) {
	switch len(successors) {
	case 0:
		return []Edge{{Relation: "deleted"}}, nil
	case 1:
		if successors[0] != id {
			return []Edge{{"superseded", successors[0]}}, nil
		}
		var edges []Edge
		if moved {
			edges = append(edges, Edge{"moved", id})
		}
		if renamed {
			edges = append(edges, Edge{"renamed", id})
		}
		return edges, nil
	}
	seen := map[string]bool{id: true}
	edges := make([]Edge, 0, len(successors))
	for _, to := range successors {
		if seen[to] {
			return nil, errors.New("clause_invalid_split")
		}
		seen[to] = true
		edges = append(edges, Edge{"split", to})
	}
	return edges, nil
}
