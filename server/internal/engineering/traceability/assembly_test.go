package traceability

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

func TestAssemblyBudgetAndSemanticSnapshot(t *testing.T) {
	small := clauses.Clause{ClauseID: "2", SectionAnchor: "BR-4", PageSlug: "rules", RevisionNumber: 2,
		RelationKind: "changes", BasisAnchor: "rules#BR-4@v1", BasisSemanticID: "old", SemanticVersionID: "new",
		TargetClauseVersionID: "v2", Body: strings.Repeat("界", 3100)}
	large := clauses.Clause{ClauseID: "1", SectionAnchor: "BR-3", RelationKind: "verifies", SemanticVersionID: "long",
		Body: strings.Repeat("省", ContractBudget), ChangeHint: "已有新版"}
	a := Assemble("issue", []clauses.Clause{small, large})
	a.AddBackground([]string{large.Body, "read more"})
	if len(a.AssembledClauses) != 1 || a.AssembledClauses[0].ClauseID != small.ClauseID || len(a.OmittedClauses) != 1 ||
		!strings.Contains(a.Text, small.Body) || strings.Contains(a.Text, "省") || !strings.Contains(a.Text, small.BasisAnchor) ||
		!strings.Contains(a.Text, "read more\n\n未装配条款清单（共 1 条）") || !strings.Contains(a.Text, "已有新版") ||
		a.UsedRunes != utf8.RuneCountInString(a.Text) || a.UsedRunes > ContractBudget {
		t.Fatalf("incorrect delivery or budget: %d runes, %d direct, %d omitted", a.UsedRunes, len(a.AssembledClauses), len(a.OmittedClauses))
	}
	small.TargetClauseVersionID, small.RevisionNumber, small.Body = "v3", 3, "edited"
	large.ChangeHint = ""
	if b := Assemble("issue", []clauses.Clause{large, small}); b.SnapshotSHA256 != a.SnapshotSHA256 {
		t.Fatal("editorial change, input order or hints changed the semantic snapshot")
	}
	large.SemanticVersionID = "revised"
	if b := Assemble("issue", []clauses.Clause{large, small}); b.SnapshotSHA256 == a.SnapshotSHA256 {
		t.Fatal("an omitted obligation changed without invalidating the snapshot")
	}
}

func TestAssemblyExactFitAndOverflow(t *testing.T) {
	c := clauses.Clause{ClauseID: "1", SectionAnchor: "BR-1"}
	empty := Assemble("issue", []clauses.Clause{c})
	c.Body = strings.Repeat("合", ContractBudget-empty.UsedRunes)
	if a := Assemble("issue", []clauses.Clause{c}); a.UsedRunes != ContractBudget || len(a.OmittedClauses) != 0 {
		t.Fatal("exact fit was dropped")
	}
	c.Body += "界"
	if a := Assemble("issue", []clauses.Clause{c}); len(a.OmittedClauses) != 1 || strings.Contains(a.Text, "合") {
		t.Fatal("overflow must omit the whole clause")
	}
	line := strings.Repeat("景", ContractBudget-empty.UsedRunes-utf8.RuneCountInString("\n\n关联背景（仅供参考）\n- "))
	empty.AddBackground([]string{line + "界", line})
	if empty.UsedRunes != ContractBudget || !strings.HasSuffix(empty.Text, line) {
		t.Fatal("background must skip overflow and keep an exact fit")
	}
}
