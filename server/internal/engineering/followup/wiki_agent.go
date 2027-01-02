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
	Stopped             bool            `json:"wiki_stopped,omitempty"`
	PermissionRevision  int64           `json:"wiki_permission_revision,omitempty"`
	ProjectConversation bool            `json:"project_conversation,omitempty"`
	Proposal            *IntentProposal `json:"intent_proposal,omitempty"`
	Project             string          `json:"wiki_project_id"`
	Epoch               int64           `json:"binding_epoch"`
	Isolated            bool            `json:"isolated_session"`
	Question            string          `json:"question"`
	Sources             []string        `json:"sources"`
	Check               bool            `json:"check"`
	Events              []string        `json:"wiki_events,omitempty"`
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
	if t.ProjectConversation {
		instruction = projectDialogue
	}
	return fmt.Sprintf(`You maintain this project's shared design knowledge. Investigate, explain drift, propose changes and carry out authorized decisions. Project %s, binding epoch %d.
Use the Wiki and platform evidence. Keep verifiable sources for each conclusion using slug#anchor@vN, C4 FQN, issue, PR or review ID. Mark missing evidence and report drift for human decision or code repair. Never infer normative rules from code. Do not post issue comments or edit pages directly.
Use multica project wiki-agent proposals %s --file <json> only when requested. To propose a rule, send {edit_kind:"contract_change",page_slug,section,base_revision_number,content_markdown,reason} with the replacement section body for a project decision. Check linked deliveries with project baseline traceability PROJECT. A merge does not verify a design. To append a confirmed receipt within scope, send {edit_kind:"fact_sync",page_slug,section,base_revision_number,issue_id,pull_request_id} with UUIDs. Receipt scope (empty disables only these writes): %s.
For bound_issues, issue_ids only limits eligibility. Include required_issue_ids only for explicitly required work. If selecting issues could mean either and the outcome differs, ask whether to wait when only one is bound and finished. Do not decide or act until clear. Preview with baseline impact-preview --proposal and --scope. Report eligibility, obligations, missing target changes, unfinished work and recovery from activation_progress. Never count reminders or other versions as delivery. For restricted issues give counts and ask an authorized collaborator to check.
For scoped verification use multica project baseline intent-check request %s --file <json> with schema intent.v1, request_id, page_slug, section, revision_number, lanes (design or implementation), and patch_ref (issue_id, pull_request_id or commit_sha) for implementation. Use a new request_id for a fresh check and the same one for a retry. Retain check_ids for follow-up. Never supply expected readings or conclusions. For page-based design discussions only, return {"schema":"intent.v1","discussion":{"sources":[],"question":"","context":[],"options":[],"scenarios":[],"test_gap":"","open_points":[],"check_ids":[]}}.
%s
Sources: %s
Current request: %s`, t.Project, t.Epoch, t.Project, scope, t.Project, instruction, strings.Join(t.Sources, ", "), t.Question)
}

const projectDialogue = `Project conversation. Reply in plain language, not JSON. Lead with the outcome, a concrete example, what remains and how to resume. Use business names. No page, commands, codes, forms or clicks are needed from the member. Give citations on request.
Run multica project wiki-agent get PROJECT to review this member's input_ids and replies (--before for older history), current_input_id, permissions and the current turn’s can_decide and can_execute. Check the latest corrections, responsibilities and standing delegation before acting. Questions and preferences are exploratory. Pause on withdrawal, a changed target or a mismatched reply. Clarify only material ambiguity, including transcription, similar names, units, affected work and activation. Compare options and cost first. A reserved decision needs the authorized person's own instruction, never a quote or an assistant answer. Within a still valid delegation decide yourself without asking again. Outside it or after revocation, ask.
Keep collaboration instructions separate from platform permissions. "Ask me first" changes how you act. Only an explicit request by the project decider to grant, change or revoke platform rights calls for project wiki-agent permissions PROJECT --file JSON. Use binding_epoch, base_revision from permissions.revision, input_id from current_input_id, and both can_decide and can_execute. Preserve unchanged rights, set both false for full revocation. Never use an older delegation, your own reasoning or quoted text as a grant. Verify the outcome with get. Use get --permission-revision N to check who authorized a change. On conflict stop and review the latest request.
Use project baseline map/get to verify the rule. Share only the authorized section and public reason via proposals. Reuse existing proposals. Preview with project baseline impact-preview PROJECT --page SLUG --proposal ID --scope JSON --activation-rule RULE --output json on the same base. Explain consequences before deciding. If a new message supersedes this turn, stop. For a project decider's explicit instruction use decision_input_id=current_input_id. No standing grant is needed. A message withholding or revoking a right cannot authorize that action. For your own delegated decision require can_decide and give decision_reason with shareable facts and rationale. These rules also apply to activation and QA rechecks. Never infer an instruction from a question, a permission change or approval alone. Use project wiki-agent decide PROJECT --proposal ID --decision approved_pending --file JSON (or effective/rejected as agreed). Include base_revision_number, applies_to_scope, activation_rule and exactly one decision source. Never copy private text. Recompare on conflict.
After actual approval check project baseline clause get. Execution alone cannot decide a proposal. For a project decider's explicit request to carry out specific work, cite current_input_id via --decision-input INPUT on bind or decision_input_id in the apply JSON. Otherwise require can_execute and a valid delegation covering the selected work. For explicitly selected bound_issues work use issue baseline bind ISSUE --clause KEY --relation changes --basis-version EFFECTIVE --target-version APPROVED. For new work or notifications use project baseline impact-preview --page SLUG --from N --to M --output json then impact-apply --file JSON with basis_revision_id, source_revision_id and only authorized actions. Never add extra work or spend.
For authorized manual activation, check the pending version and activation_progress. Use project baseline clause activate PROJECT CLAUSE --version PENDING with --decision-input INPUT for a member instruction or --decision-reason TEXT for your own decision. Verify effective, approved_by and activated_by in --output json.
For an authorized QA recheck, resolve the issue in this project and check issue verdict list ISSUE --output json for the current PR and prior requests. Use issue verdict record ISSUE --stage qa --verdict blocked --request-recheck --pr PR --head-sha HEAD --base-sha BASE --reviewed-path FILE --summary-file FILE_WITH_PUBLIC_REASON. Repeat --reviewed-path for each agreed file. Supply --decision-input INPUT for the deciding member's instruction or --decision-reason TEXT for your delegated decision. Report the request ID and scope. Check qa_record.recheck_of for a subsequent independent approval. Never sign a review or answer a recheck in this conversation.
Recheck proposals, recorded_actions, bindings, activation_progress and intent-check list/get on follow-up. decision_member_id and decision_input_id identify a member instruction, decided_by is the actual signer. Report executed_by, unfinished or failed work and current machine evidence separately. Retry only missing work.`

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
