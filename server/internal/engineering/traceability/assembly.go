// Package traceability assembles the versioned contracts bound to an issue.
package traceability

import (
	"cmp"
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

const ContractBudget = 6000

// Clause keeps the delivered version and its semantic identity separate.
// Bodies stay in the prompt. A receipt can be checked against the Wiki revision.
type Clause struct {
	TargetProjectID       string `json:"target_project_id"`
	ClauseID              string `json:"clause_id"`
	ClauseKey             string `json:"clause_key"`
	RelationKind          string `json:"relation_kind"`
	TargetClauseVersionID string `json:"target_clause_version_id"`
	SemanticVersionID     string `json:"semantic_version_id"`
	VersionState          string `json:"version_state"`
	PageSlug              string `json:"page_slug"`
	SectionAnchor         string `json:"section_anchor"`
	RevisionNumber        int32  `json:"revision_number"`
	Title                 string `json:"title"`
	Body                  string `json:"-"`
	BasisClauseVersionID  string `json:"basis_clause_version_id,omitempty"`
	BasisSemanticID       string `json:"basis_semantic_version_id,omitempty"`
	BasisAnchor           string `json:"basis_anchor,omitempty"`
	NewerClauseVersionID  string `json:"newer_clause_version_id,omitempty"`
	ChangeHint            string `json:"change_hint,omitempty"`
}

// An unversioned get can return a newer draft than the one in the prompt.
func ReadCommand(project, slug, anchor string, revision int32) string {
	command := "multica project baseline get " + project + " --page " + slug
	if anchor != "" {
		command += " --section '" + strings.ReplaceAll(anchor, "'", "'\\''") + "'"
	}
	return fmt.Sprintf("%s --revision %d", command, revision)
}

func (c Clause) Label() string {
	label := fmt.Sprintf("%s %s#%s@v%d (%s)", c.RelationKind, c.PageSlug, c.SectionAnchor, c.RevisionNumber, c.VersionState)
	if c.BasisAnchor != "" {
		label += " · 原版 " + c.BasisAnchor
	}
	if c.ChangeHint != "" {
		label += " · " + c.ChangeHint
	}
	return label + " · `" + ReadCommand(c.TargetProjectID, c.PageSlug, c.SectionAnchor, c.RevisionNumber) + "`"
}

type ContractAssemblyReceipt struct {
	SnapshotSHA256   string   `json:"snapshot_sha256"`
	AssembledClauses []Clause `json:"assembled_clauses"`
	OmittedClauses   []Clause `json:"omitted_clauses"`
	BudgetRunes      int      `json:"budget_runes"`
	UsedRunes        int      `json:"used_runes"`
}

type Assembly struct {
	ContractAssemblyReceipt
	Text      string `json:"text"`
	directEnd int
}

func (c Clause) bodyRunes() int {
	// Additional cost of a full clause over the compact omission line.
	return utf8.RuneCountInString("\n · \n") + utf8.RuneCountInString(c.Title) + utf8.RuneCountInString(c.Body)
}

// SnapshotDigest orders the obligations in place and identifies the whole
// contract by its pinned semantics, independently of prompt rendering.
func SnapshotDigest(targets []Clause) string {
	if len(targets) == 0 {
		return ""
	}
	slices.SortFunc(targets, func(x, y Clause) int {
		return cmp.Or(cmp.Compare(x.TargetProjectID, y.TargetProjectID), cmp.Compare(x.ClauseID, y.ClauseID), cmp.Compare(x.RelationKind, y.RelationKind))
	})
	hash := sha256.New()
	for _, c := range targets {
		fmt.Fprintln(hash, c.TargetProjectID, c.ClauseID, c.RelationKind, c.BasisSemanticID, c.SemanticVersionID)
	}
	return fmt.Sprintf("%x", hash.Sum(nil))
}

// Assemble hashes the entire applicable contract, including omitted obligations.
// Workflows, editorial revisions, drift notices and background summaries do
// not change the contract a review is about.
func Assemble(issueID string, targets []Clause) Assembly {
	a := Assembly{ContractAssemblyReceipt: ContractAssemblyReceipt{
		AssembledClauses: []Clause{}, OmittedClauses: []Clause{}, BudgetRunes: ContractBudget,
	}}
	if len(targets) == 0 {
		return a
	}
	a.SnapshotSHA256 = SnapshotDigest(targets)
	a.Text = "### 本单直接契约条款\n契约快照 " + a.SnapshotSHA256
	footer := func(count int) string {
		return fmt.Sprintf("\n\n未装配条款清单（共 %d 条）· 超出预算，完整清单见 `multica issue baseline context %s --output json`", count, issueID)
	}
	// Reserve the compact list first. An oversized clause must not crowd
	// out a later short one. Never split a clause or a multibyte character.
	remaining := ContractBudget - utf8.RuneCountInString(a.Text)
	labels, bodies := 0, 0
	for _, c := range targets {
		labels += utf8.RuneCountInString("\n- " + c.Label())
		bodies += c.bodyRunes()
	}
	if bodies+labels > remaining {
		remaining -= utf8.RuneCountInString(footer(len(targets)))
	}
	// When even the labels overflow, use the receipt for the exhaustive
	// list and keep as many complete direct clauses in the prompt as fit.
	reserveLabels := labels <= remaining
	if reserveLabels {
		remaining -= labels
	}
	for _, c := range targets {
		cost := c.bodyRunes()
		if !reserveLabels {
			cost += utf8.RuneCountInString("\n- " + c.Label())
		}
		if cost > remaining {
			a.OmittedClauses = append(a.OmittedClauses, c)
			continue
		}
		remaining -= cost
		a.AssembledClauses = append(a.AssembledClauses, c)
		a.Text += "\n\n- " + c.Label() + " · " + c.Title + "\n" + c.Body
	}
	a.directEnd = len(a.Text)
	if n := len(a.OmittedClauses); n > 0 {
		a.Text += footer(n)
		for _, c := range a.OmittedClauses {
			line := "\n- " + c.Label()
			if utf8.RuneCountInString(a.Text)+utf8.RuneCountInString(line) > ContractBudget {
				break
			}
			a.Text += line
		}
	}
	a.UsedRunes = utf8.RuneCountInString(a.Text)
	return a
}

// Background has lower priority than every direct clause and the omission list.
func (a *Assembly) AddBackground(lines []string) {
	var text string
	for _, line := range lines {
		entry := "\n- " + line
		if text == "" {
			entry = "\n\n关联背景（仅供参考）" + entry
		}
		cost := utf8.RuneCountInString(entry)
		if a.UsedRunes+cost > a.BudgetRunes {
			continue
		}
		text += entry
		a.UsedRunes += cost
	}
	if text != "" {
		a.Text = a.Text[:a.directEnd] + text + a.Text[a.directEnd:]
	}
}
