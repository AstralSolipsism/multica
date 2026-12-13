import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const viewerModuleLoaded = vi.hoisted(() => vi.fn());

vi.mock("./labrastro-glb-viewer", () => {
  viewerModuleLoaded();
  return { default: () => <div>Lazy viewer loaded</div> };
});

beforeEach(() => {
  vi.resetModules();
  viewerModuleLoaded.mockClear();
});

describe("GLB viewer lazy boundary", () => {
  it("does not load the viewer module until a GLB preview is rendered", async () => {
    // Module evaluation timing is the behavior under test; a static import cannot assert it.
    const { LabrastroGlbPreview } = await import("./labrastro-glb-preview");
    expect(viewerModuleLoaded).not.toHaveBeenCalled();

    render(
      <LabrastroGlbPreview
        filename="robot.glb"
        mediaUrl="https://cdn.example.test/robot.glb"
        attachmentId={null}
        workspaceId={null}
        metadataSource="workspace"
        loading={<div>Loading preview</div>}
        renderFallback={(message) => <div>{message}</div>}
      />,
    );
    expect(await screen.findByText("Lazy viewer loaded")).toBeInTheDocument();
    expect(viewerModuleLoaded).toHaveBeenCalledTimes(1);
  });
});
