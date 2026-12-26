// Package followup handles actions taken after a baseline review.
package followup

import (
	"fmt"
	"slices"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

// WikiTurn is persisted on the chat input, so retries retain the same
// authority and citations even after the page or the agent changes.
type WikiTurn struct {
	Project  string   `json:"wiki_project_id"`
	Epoch    int64    `json:"binding_epoch"`
	Isolated bool     `json:"isolated_session"`
	Question string   `json:"question"`
	Sources  []string `json:"sources"`
	Check    bool     `json:"check"`
	Events   []string `json:"wiki_events,omitempty"`
}

func (t WikiTurn) Prompt(scope []byte) string {
	return fmt.Sprintf(`You are the project's Wiki Agent. Project %s, binding epoch %d.
Use the Wiki and platform evidence. Cite each conclusion with slug#anchor@vN, C4 FQN, issue, PR or review ID. Mark missing evidence and report drift for human decision or code repair. Never infer normative rules from code. Do not post to issues or edit pages directly.
Use multica project wiki-agent proposals %s --file <json> only when requested. To propose a rule, send {edit_kind:"contract_change",page_slug,section,base_revision_number,content_markdown,reason} with the replacement section body for a human decision. For a confirmed merged delivery, send only {edit_kind:"fact_sync",page_slug,section,base_revision_number,issue_id,pull_request_id} with UUIDs. Authorized fact sections: %s.
Sources: %s
%s`, t.Project, t.Epoch, t.Project, scope, strings.Join(t.Sources, ", "), t.Question)
}

// Replace only the selected clause's own body. Neither a nested section nor
// a heading in the proposed body can silently change a second contract.
func ChangeBody(page, content, section, body string) (string, error) {
	merged, err := engineering.EditSectionBody(content, section, func(string) string {
		return "\n" + strings.TrimSpace(body) + "\n\n"
	})
	if err != nil {
		return "", err
	}
	before, after := clauses.Sections(page, content), clauses.Sections(page, merged)
	invalid := &engineering.Error{Code: "wiki_agent_single_clause_required"}
	if len(before) != len(after) {
		return "", invalid
	}
	found := false
	for i, c := range before {
		found = found || c.Anchor == section
		if c.Key != after[i].Key || (c.Anchor != section && c.Hash != after[i].Hash) {
			return "", invalid
		}
	}
	if !found {
		return "", invalid
	}
	return merged, nil
}

// A fact is a server-rendered receipt, never free-form text supplied by a model.
func DeliveryReceipt(content, section, issue, pr string, number int32) (string, error) {
	receipt := fmt.Sprintf("> Delivery · Issue %s · merged PR #%d (%s)", issue, number, pr)
	return engineering.EditSectionBody(content, section, func(body string) string {
		for line := range strings.SplitSeq(body, "\n") {
			if strings.TrimSpace(line) == receipt {
				return body
			}
		}
		return "\n" + receipt + "\n\n" + body
	})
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
