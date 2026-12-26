import { expect, it } from "vitest";
import { renderWithI18n } from "../../test/i18n";
import { ClauseSelection, draftClauseKeys } from "./engineering-baseline-clause-panel";

it("shows only current explicit Wiki keys, including indented and Unicode headings", () => {
  const keys = draftClauseKeys([
    "---", "title: Rules", "# [META-1] hidden", "---",
    "   ## [BR-1] One", "### [条款_2-乙] Two", "## [WIP - Draft]",
    "## [BR-]", "## [BR-" + "x".repeat(65) + "]", "~~~", "# [CODE-1]", "~~~",
  ].join("\n"));
  expect([...keys]).toEqual(["BR-1", "条款_2-乙"]);
  const { container } = renderWithI18n(
    <ClauseSelection keys={keys} selected={["BR-1", "REMOVED-1"]} onSelect={() => {}} kind="" onKind={() => {}} />,
    { locale: "zh-Hans" },
  );
  expect(container.textContent).not.toContain("REMOVED-1");
  expect(container.querySelectorAll('[aria-checked="true"]')).toHaveLength(1);
});
