import { StrictMode } from "react";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderWithI18n } from "../../../test/i18n";
import { WikiMarkdown } from "./engineering-baseline-markdown";

it("keeps server section anchors on Wiki headings under Strict Mode", () => {
  renderWithI18n(
    <StrictMode>
      <WikiMarkdown
        markdown={"## Architecture\n\n#### Details\n\n## Release"}
        sections={[
          { anchor: "delivery-architecture", title: "Architecture", level: 2 },
          { anchor: "delivery-release", title: "Release", level: 2 },
        ]}
      />
    </StrictMode>,
  );

  expect(screen.getByRole("heading", { name: "Architecture" })).toHaveAttribute("id", "s-delivery-architecture");
  expect(screen.getByRole("heading", { name: "Details" })).not.toHaveAttribute("id");
  expect(screen.getByRole("heading", { name: "Release" })).toHaveAttribute("id", "s-delivery-release");
});
