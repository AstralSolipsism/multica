// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithI18n } from "../../test/i18n";
import { StarMapControls, type StarMapControlsProps } from "./star-map-controls";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const RESULTS = [
  { id: "a", identifier: "OL-1", title: "Alpha" },
  { id: "b", identifier: "OL-2", title: "Beta" },
];

const baseProps: StarMapControlsProps = {
  layout: "cluster",
  onLayoutChange: vi.fn(),
  intent: "line",
  onIntentChange: vi.fn(),
  scale: "macro",
  onScaleChange: vi.fn(),
  orbiting: false,
  onToggleOrbit: vi.fn(),
  linking: false,
  onToggleLinking: vi.fn(),
  layers: { manual: true, wakeup: true, mention: true, stage: true, completed: false },
  onToggleLayer: vi.fn(),
  query: "OL",
  onQueryChange: vi.fn(),
  results: RESULTS,
  onLocate: vi.fn(),
  onHome: vi.fn(),
  onOpenLegacy: vi.fn(),
};

function renderControls(overrides: Partial<StarMapControlsProps> = {}) {
  const props = { ...baseProps, ...overrides };
  renderWithI18n(<StarMapControls {...props} />);
  return props;
}

const searchBox = () => screen.getByRole("combobox");
const options = () => screen.queryAllByRole("option");
const selectedLabel = () =>
  options().find((option) => option.getAttribute("aria-selected") === "true")
    ?.textContent;

describe("StarMapControls search popover", () => {
  it("closes on Escape and ignores Enter while closed", async () => {
    const user = userEvent.setup();
    const props = renderControls();

    await user.click(searchBox());
    expect(options()).toHaveLength(2);

    await user.keyboard("{Escape}");
    expect(options()).toHaveLength(0);

    await user.keyboard("{Enter}");
    expect(props.onLocate).not.toHaveBeenCalled();
  });

  it("reopens on an arrow key and wraps navigation at both ends", async () => {
    const user = userEvent.setup();
    renderControls();

    await user.click(searchBox());
    await user.keyboard("{Escape}");
    await user.keyboard("{ArrowDown}");
    expect(options()).toHaveLength(2);
    expect(selectedLabel()).toContain("OL-1");

    await user.keyboard("{ArrowUp}");
    expect(selectedLabel()).toContain("OL-2");
    await user.keyboard("{ArrowDown}");
    expect(selectedLabel()).toContain("OL-1");
  });

  it("locates the first result after typing narrows the list", async () => {
    const user = userEvent.setup();
    const onLocate = vi.fn();
    function FilteringControls() {
      const [query, setQuery] = React.useState("OL");
      const results = RESULTS.filter((result) =>
        `${result.identifier} ${result.title}`.toLowerCase().includes(query.toLowerCase()),
      );
      return (
        <StarMapControls
          {...baseProps}
          onLocate={onLocate}
          onQueryChange={setQuery}
          query={query}
          results={results}
        />
      );
    }
    renderWithI18n(<FilteringControls />);

    await user.click(searchBox());
    await user.keyboard("{ArrowDown}{ArrowDown}");
    await user.clear(searchBox());
    await user.type(searchBox(), "beta");
    expect(options()).toHaveLength(1);

    await user.keyboard("{Enter}");
    expect(onLocate).toHaveBeenCalledWith("b");
  });

  it("stays open when the focused input is clicked and locates the Enter selection", async () => {
    const user = userEvent.setup();
    const props = renderControls();

    await user.click(searchBox());
    await user.click(searchBox());
    expect(options()).toHaveLength(2);

    await user.keyboard("{ArrowDown}{Enter}");
    expect(props.onLocate).toHaveBeenCalledWith("b");
    expect(options()).toHaveLength(0);
  });
});
