// Package traceability assembles the versioned contracts bound to an issue.
package traceability

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

const ContractBudget = 6000

// An unversioned get can return a newer draft than the one in the prompt.
func ReadCommand(project, slug, anchor string, revision int32) string {
	command := "multica project baseline get " + project + " --page " + slug
	if anchor != "" {
		command += " --section '" + strings.ReplaceAll(anchor, "'", "'\\''") + "'"
	}
	return fmt.Sprintf("%s --revision %d", command, revision)
}

func clauseLabel(c clauses.Clause) string {
	label := fmt.Sprintf("%s %s#%s@v%d (%s)", c.RelationKind, c.PageSlug, c.SectionAnchor, c.RevisionNumber, c.VersionState)
	if c.BasisAnchor != "" {
		label += " · 原版 " + c.BasisAnchor
	}
	if c.ChangeHint != "" {
		label += " · " + c.ChangeHint
	}
	return label + " · `" + ReadCommand(c.TargetProjectID, c.PageSlug, c.SectionAnchor, c.RevisionNumber) + "`"
}

type Assembly struct {
	clauses.ContractAssemblyReceipt
	Text      string `json:"text"`
	directEnd int
}

func bodyRunes(c clauses.Clause) int {
	// Additional cost of a full clause over the compact omission line.
	return utf8.RuneCountInString("\n · \n") + utf8.RuneCountInString(c.Title) + utf8.RuneCountInString(c.Body)
}

// Assemble hashes the entire applicable contract, including omitted obligations.
// Workflows, editorial revisions, drift notices and background summaries do
// not change the contract a review is about.
func Assemble(issueID string, targets []clauses.Clause) Assembly {
	a := Assembly{ContractAssemblyReceipt: clauses.ContractAssemblyReceipt{
		AssembledClauses: []clauses.Clause{}, OmittedClauses: []clauses.Clause{}, BudgetRunes: ContractBudget,
	}}
	if len(targets) == 0 {
		return a
	}
	a.SnapshotSHA256 = clauses.SnapshotDigest(targets)
	a.Text = "### 本单直接契约条款\n契约快照 " + a.SnapshotSHA256
	footer := func(count int) string {
		return fmt.Sprintf("\n\n未装配条款清单（共 %d 条）· 超出预算，完整清单见 `multica issue baseline context %s --output json`", count, issueID)
	}
	// Reserve the compact list first. An oversized clause must not crowd
	// out a later short one. Never split a clause or a multibyte character.
	remaining := ContractBudget - utf8.RuneCountInString(a.Text)
	labels, bodies := 0, 0
	for _, c := range targets {
		labels += utf8.RuneCountInString("\n- " + clauseLabel(c))
		bodies += bodyRunes(c)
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
		cost := bodyRunes(c)
		if !reserveLabels {
			cost += utf8.RuneCountInString("\n- " + clauseLabel(c))
		}
		if cost > remaining {
			a.OmittedClauses = append(a.OmittedClauses, c)
			continue
		}
		remaining -= cost
		a.AssembledClauses = append(a.AssembledClauses, c)
		a.Text += "\n\n- " + clauseLabel(c) + " · " + c.Title + "\n" + c.Body
	}
	a.directEnd = len(a.Text)
	if n := len(a.OmittedClauses); n > 0 {
		a.Text += footer(n)
		for _, c := range a.OmittedClauses {
			line := "\n- " + clauseLabel(c)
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
