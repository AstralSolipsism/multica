package engineering

import (
	"html"
	"strings"
	"testing"
)

func TestCommentMarkdownRewritesOnlyCalloutFirstLines(t *testing.T) {
	source := "> [!warning]-\n> body\n> [!note] not-a-first-line\n\n> [!mystery]+ 核心 **结论**\n> body\n```md\n> [!tip] fenced\n```"
	got := commentMarkdown(source)
	if !strings.Contains(got, ">\n> body") || !strings.Contains(got, "> 核心 **结论**\n>\n> body") || !strings.Contains(got, "> [!note] not-a-first-line") || !strings.Contains(got, "> [!tip] fenced") {
		t.Fatalf("callout rewrite=%q", got)
	}
}

func TestAnnotationTicketEscapesEveryMentionSurface(t *testing.T) {
	input := "```\n[@other](mention://agent/abc) & [link](https://x)\n```"
	got := AnnotationTicketText(input)
	if strings.Contains(got, "mention://") || strings.ContainsAny(got, "\r\n`") {
		t.Fatalf("unsafe ticket text: %s", got)
	}
	const summary = `Keep "quotes" & <text> 'unchanged'`
	if got := html.UnescapeString(AnnotationTicketText(summary)); got != summary {
		t.Fatalf("escaping changed displayed summary: %s", got)
	}
}
