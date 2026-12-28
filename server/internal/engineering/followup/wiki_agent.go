// Package followup handles actions taken after a baseline review.
package followup

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// WikiTurn is persisted on the chat input, so retries retain the same
// authority and citations even after the page or the agent changes.
type WikiTurn struct {
	Proposal *IntentProposal `json:"intent_proposal,omitempty"`
	Project  string          `json:"wiki_project_id"`
	Epoch    int64           `json:"binding_epoch"`
	Isolated bool            `json:"isolated_session"`
	Question string          `json:"question"`
	Sources  []string        `json:"sources"`
	Check    bool            `json:"check"`
	Events   []string        `json:"wiki_events,omitempty"`
}

type IntentProposal struct {
	Epoch   int64  `json:"binding_epoch"`
	Content string `json:"content_markdown"`
	Reason  string `json:"reason"`
	Page    string `json:"page_slug"`
	Section string `json:"section"`
	Base    int32  `json:"base_revision_number"`
}

func (t WikiTurn) Prompt(scope []byte) string {
	var instruction string
	if p := t.Proposal; p != nil {
		raw, _ := json.Marshal(map[string]any{"edit_kind": "contract_change", "page_slug": p.Page, "section": p.Section, "base_revision_number": p.Base, "content_markdown": p.Content, "reason": p.Reason})
		instruction = "Submit exactly this approved projection via proposals. Do not add conversation details: " + string(raw)
	}
	return fmt.Sprintf(`You are the project's Wiki Agent. Project %s, binding epoch %d.
Use the Wiki and platform evidence. Cite each conclusion with slug#anchor@vN, C4 FQN, issue, PR or review ID. Mark missing evidence and report drift for human decision or code repair. Never infer normative rules from code. Do not post to issues or edit pages directly.
Use multica project wiki-agent proposals %s --file <json> only when requested. To propose a rule, send {edit_kind:"contract_change",page_slug,section,base_revision_number,content_markdown,reason} with the replacement section body for a human decision. For a confirmed merged delivery, send only {edit_kind:"fact_sync",page_slug,section,base_revision_number,issue_id,pull_request_id} with UUIDs. Authorized fact sections: %s.
For bound_issues, issue_ids only limits eligibility. Include required_issue_ids only for explicitly required work. If selecting issues could mean either and the outcome differs, ask whether to wait when only one is bound and finished. Do not decide or act until clear. Preview with baseline impact-preview --proposal and --scope. Report eligibility, obligations, missing target changes, unfinished work and recovery from activation_progress. Never count reminders or other versions as delivery. For restricted issues give counts and ask an authorized collaborator to check.
For scoped verification use multica project baseline intent-check request %s --file <json> with schema intent.v1, request_id, page_slug, section, revision_number, lanes (design or implementation), requested (wall_ms,cpu_ms,memory_mib,db_runs), and patch_ref (issue_id, pull_request_id or commit_sha) for implementation. Cite check_ids in discussion, never supply expected readings or conclusions. For design discussions return {"schema":"intent.v1","discussion":{"sources":[],"question":"","context":[],"options":[],"scenarios":[],"test_gap":"","open_points":[],"check_ids":[]}}.
%s
Sources: %s
%s`, t.Project, t.Epoch, t.Project, scope, t.Project, instruction, strings.Join(t.Sources, ", "), t.Question)
}

type WikiSignal struct{ Key, Source string }

// Keep only live keys. A new event is acknowledged when its investigation
// succeeds, so a cancelled turn cannot consume work during a handover.
func ScreenWiki(previous []string, signals []WikiSignal) (checked []string, turn WikiTurn) {
	known := make(map[string]bool, len(previous))
	for _, key := range previous {
		known[key] = true
	}
	seen := make(map[string]bool, len(signals))
	checked = []string{}
	turn.Check = true
	turn.Question = "Reconcile the changed contracts, deliveries or unresolved references. Report gaps with evidence. Do not change requirements."
	for _, s := range signals {
		if seen[s.Key] {
			continue
		}
		seen[s.Key] = true
		if known[s.Key] || s.Source == "" {
			checked = append(checked, s.Key)
		} else if len(turn.Events) < 30 {
			turn.Events = append(turn.Events, s.Key)
			turn.Sources = append(turn.Sources, s.Source)
		}
	}
	return checked, turn
}

func InFactScope(scope []string, page, section string) bool {
	return slices.ContainsFunc(scope, func(key string) bool {
		if prefix, ok := strings.CutSuffix(key, "*"); ok {
			return prefix != "" && (strings.HasPrefix(section, prefix) || strings.HasPrefix(page+"#"+section, prefix))
		}
		return section == key || page+"#"+section == key
	})
}
