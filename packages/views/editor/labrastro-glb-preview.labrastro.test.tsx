import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  MeshStandardMaterial,
  Raycaster,
  Scene,
  Skeleton,
  SkinnedMesh,
  Texture,
  Uint16BufferAttribute,
  Vector3,
} from "three";
import { fetchGlbArrayBuffer } from "./labrastro-glb-data";
import {
  assertSelfContainedGlb,
  countGlbTriangles,
  disposeGlbObject,
  formatGlbCoordinates,
  getGlbTranscoderPath,
  isGlbSurfaceClick,
  prepareGlbGeometryForWireframe,
  refreshGlbSkinnedBounds,
  type GlbPoint,
} from "./labrastro-glb-engine";
import LabrastroGlbViewer from "./labrastro-glb-viewer";
import { AttachmentPreviewModal } from "./attachment-preview-modal";

const {
  apiMocks,
  copyTextMock,
  toastErrorMock,
  fetchMock,
  engineState,
} = vi.hoisted(() => ({
  apiMocks: {
    getAttachment: vi.fn(),
    getAttachmentForDownload: vi.fn(),
    getAttachmentBlob: vi.fn(),
    getBaseUrl: vi.fn(() => ""),
  },
  copyTextMock: vi.fn(async (_text: string) => true),
  toastErrorMock: vi.fn(),
  fetchMock: vi.fn(),
  engineState: {
    options: null as null | {
      onPick: (point: GlbPoint | null) => void;
      onProgress: (time: number, duration: number) => void;
      onInteract: () => void;
    },
    instance: {
      load: vi.fn(),
      setWireframe: vi.fn(),
      setPlaying: vi.fn(),
      selectClip: vi.fn(),
      resetView: vi.fn(),
      clearPick: vi.fn(),
      dispose: vi.fn(),
    },
  },
}));

vi.mock("@multica/core/api", () => ({ api: apiMocks }));
vi.mock("@multica/ui/lib/clipboard", () => ({ copyText: copyTextMock }));
vi.mock("sonner", () => ({ toast: { error: toastErrorMock } }));
vi.mock("../navigation", () => ({
  useNavigation: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    pathname: "/issues",
    searchParams: new URLSearchParams(),
    hash: "",
    getShareableUrl: (path: string) => path,
  }),
}));
vi.mock("../i18n", () => ({
  useT: () => ({
    t: (selector: (resources: Record<string, Record<string, string>>) => string) =>
      selector({
        image: { download: "Download" },
        attachment: {
          copy_failed: "Copy failed",
          glb_reset_view: "Reset view",
          glb_wireframe: "Wireframe",
          glb_play: "Play",
          glb_pause: "Pause",
          glb_animation_clip: "Animation clip",
          glb_triangles: "tris",
          glb_clips: "clips",
          glb_static: "Static",
          glb_copy_coordinates: "Copy coordinates",
          glb_copied: "Copied",
          glb_clear_pick: "Clear selected point",
          glb_canvas_label: "3D model viewport",
          glb_hint_rotate: "Left-drag to rotate",
          glb_hint_zoom: "Scroll to zoom",
          glb_hint_pan: "Right-drag to pan",
          glb_hint_pick: "Click the model to pick coordinates",
          glb_hint_touch: "Touch controls",
          glb_playing: "Playing",
          glb_paused: "Paused",
          glb_preview_failed: "Couldn't load this 3D model.",
          glb_webgl_unavailable: "WebGL is unavailable.",
        },
      }),
  }),
}));

vi.mock("./labrastro-glb-engine", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    LabrastroGlbEngine: class {
      constructor(options: NonNullable<typeof engineState.options>) {
        engineState.options = options;
      }
      load(buffer: ArrayBuffer) { return engineState.instance.load(buffer); }
      setWireframe(enabled: boolean) { engineState.instance.setWireframe(enabled); }
      setPlaying(playing: boolean) { engineState.instance.setPlaying(playing); }
      selectClip(index: number) { engineState.instance.selectClip(index); }
      resetView() { engineState.instance.resetView(); }
      clearPick() { engineState.instance.clearPick(); }
      dispose() { engineState.instance.dispose(); }
    },
  };
});

function renderViewer() {
  return render(
    <LabrastroGlbViewer
      filename="robot.glb"
      mediaUrl="https://cdn.example.test/robot.glb"
      attachmentId={null}
      workspaceId={null}
      metadataSource="workspace"
      loading={<div>Loading preview</div>}
      renderFallback={(message) => <div>{message}</div>}
    />,
  );
}

function glbJsonBuffer(json: object): ArrayBuffer {
  const source = new TextEncoder().encode(JSON.stringify(json));
  const length = Math.ceil(source.length / 4) * 4;
  const buffer = new ArrayBuffer(20 + length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, buffer.byteLength, true);
  view.setUint32(12, length, true);
  view.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(buffer, 20).fill(0x20);
  new Uint8Array(buffer, 20).set(source);
  return buffer;
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockResolvedValue(new Response(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])));
  copyTextMock.mockClear().mockResolvedValue(true);
  toastErrorMock.mockReset();
  for (const mock of Object.values(apiMocks)) mock.mockReset();
  engineState.options = null;
  for (const mock of Object.values(engineState.instance)) mock.mockReset();
  engineState.instance.clearPick.mockImplementation(() => engineState.options?.onPick(null));
  engineState.instance.load.mockResolvedValue({
    triangles: 12,
    clips: [
      { name: "Idle", duration: 1.5 },
      { name: "Walk", duration: 2 },
    ],
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("GLB model utilities", () => {
  it("formats world coordinates to three decimals and normalizes negative zero", () => {
    expect(formatGlbCoordinates([-0.0004, 1.23456, -2])).toBe("(0.000, 1.235, -2.000)");
  });

  it("counts indexed and non-indexed mesh triangles", () => {
    const root = new Scene();
    const indexed = new BufferGeometry();
    indexed.setAttribute("position", new Float32BufferAttribute(new Float32Array(18), 3));
    indexed.setIndex([0, 1, 2, 3, 4, 5]);
    const plain = new BufferGeometry();
    plain.setAttribute("position", new Float32BufferAttribute(new Float32Array(9), 3));
    root.add(new Mesh(indexed), new Mesh(plain));
    expect(countGlbTriangles(root)).toBe(3);
  });

  it("accepts only a sub-4px unmodified single-pointer click", () => {
    const base = {
      start: { id: 1, x: 20, y: 20 },
      pointerId: 1,
      clientX: 23,
      clientY: 20,
      singlePointer: true,
      blocked: false,
      moved: false,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
    };
    expect(isGlbSurfaceClick(base)).toBe(true);
    expect(isGlbSurfaceClick({ ...base, clientX: 24 })).toBe(false);
    expect(isGlbSurfaceClick({ ...base, clientX: 20, moved: true })).toBe(false);
    expect(isGlbSurfaceClick({ ...base, shiftKey: true })).toBe(false);
    expect(isGlbSurfaceClick({ ...base, singlePointer: false })).toBe(false);
    expect(isGlbSurfaceClick({ ...base, blocked: true })).toBe(false);
    expect(isGlbSurfaceClick({ ...base, start: null })).toBe(false);
  });

  it("rejects external resources but keeps embedded GLB data", () => {
    expect(() => assertSelfContainedGlb(glbJsonBuffer({
      buffers: [{ uri: "mesh.bin", byteLength: 12 }],
    }))).toThrow("External GLB");
    expect(() => assertSelfContainedGlb(glbJsonBuffer({
      images: [{ uri: "https://files.example.test/texture.png" }],
    }))).toThrow("External GLB");
    expect(() => assertSelfContainedGlb(glbJsonBuffer({
      buffers: [{ byteLength: 4 }],
      images: [{ uri: "data:image/png;base64,AA==" }],
    }))).not.toThrow();
  });

  it("keeps transcoder URLs same-origin on web and relative on Electron", () => {
    expect(getGlbTranscoderPath({
      protocol: "https:",
      origin: "https://app.example.test",
      href: "https://app.example.test/issues/1",
    })).toBe("https://app.example.test/basis/");
    expect(getGlbTranscoderPath({
      protocol: "file:",
      origin: "null",
      href: "file:///opt/Labrastro/renderer/index.html",
    })).toBe("file:///opt/Labrastro/renderer/basis/");
  });

  it("refreshes current-pose skinned bounds before raycasting", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute([
      -1, 0, 0, 1, 0, 0, 0, 1, 0,
    ], 3));
    geometry.setAttribute("skinIndex", new Uint16BufferAttribute([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ], 4));
    geometry.setAttribute("skinWeight", new Float32BufferAttribute([
      1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0,
    ], 4));
    const bone = new Bone();
    const mesh = new SkinnedMesh(geometry, new MeshStandardMaterial());
    mesh.add(bone);
    mesh.bind(new Skeleton([bone]));
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
    bone.position.x = 0.4;
    mesh.updateMatrixWorld(true);
    mesh.skeleton.update();
    const raycaster = new Raycaster(new Vector3(1.2, 0.1, 1), new Vector3(0, 0, -1));
    expect(raycaster.intersectObject(mesh)).toHaveLength(0);
    refreshGlbSkinnedBounds(mesh);
    expect(raycaster.intersectObject(mesh)).toHaveLength(1);
  });

  it("packs non-indexed interleaved positions for valid wireframe indices", () => {
    const geometry = new BufferGeometry();
    const data = new InterleavedBuffer(new Float32Array([
      0, 0, 0, 9, 9, 1, 0, 0, 9, 9, 0, 1, 0, 9, 9,
      0, 0, 1, 9, 9, 1, 0, 1, 9, 9, 0, 1, 1, 9, 9,
    ]), 5);
    geometry.setAttribute("position", new InterleavedBufferAttribute(data, 3, 0));
    prepareGlbGeometryForWireframe(geometry);
    const position = geometry.getAttribute("position");
    expect((position as InterleavedBufferAttribute).isInterleavedBufferAttribute).not.toBe(true);
    expect(position.array).toEqual(new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1,
    ]));
  });

  it("releases shared geometry, material and texture resources exactly once", () => {
    const root = new Scene();
    const geometry = new BufferGeometry();
    const material = new MeshStandardMaterial();
    const texture = new Texture();
    material.map = texture;
    root.add(new Mesh(geometry, material), new Mesh(geometry, material));
    const geometryDispose = vi.spyOn(geometry, "dispose");
    const materialDispose = vi.spyOn(material, "dispose");
    const textureDispose = vi.spyOn(texture, "dispose");
    disposeGlbObject(root);
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    expect(textureDispose).toHaveBeenCalledTimes(1);
  });
});

describe("authenticated GLB bytes", () => {
  it("uses workspace metadata and authenticated bytes in proxy mode", async () => {
    apiMocks.getAttachment.mockResolvedValue({ download_url: "/api/attachments/att-1/download" });
    apiMocks.getAttachmentBlob.mockResolvedValue(new Blob([Uint8Array.from([1, 2, 3])]));
    const controller = new AbortController();
    const result = await fetchGlbArrayBuffer({
      attachmentId: "att-1",
      workspaceId: "workspace-1",
      mediaUrl: "/api/attachments/att-1/download",
      metadataSource: "workspace",
    }, controller.signal);
    expect(result.byteLength).toBe(3);
    expect(apiMocks.getAttachment).toHaveBeenCalledWith("att-1", { workspaceId: "workspace-1" });
    expect(apiMocks.getAttachmentBlob).toHaveBeenCalledWith("att-1", controller.signal);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses markdown-link metadata and a signed external URL without authenticated bytes", async () => {
    apiMocks.getAttachmentForDownload.mockResolvedValue({
      download_url: "https://cdn.example.test/signed/robot.glb",
    });
    const controller = new AbortController();
    await fetchGlbArrayBuffer({
      attachmentId: "att-1",
      workspaceId: null,
      mediaUrl: "/api/attachments/att-1/download",
      metadataSource: "markdown-link",
    }, controller.signal);
    expect(apiMocks.getAttachmentForDownload).toHaveBeenCalledWith("att-1");
    expect(apiMocks.getAttachment).not.toHaveBeenCalled();
    expect(apiMocks.getAttachmentBlob).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("https://cdn.example.test/signed/robot.glb", {
      signal: controller.signal,
    });
  });
});

describe("GLB viewer contracts", () => {
  it("drives controls, copies picked coordinates and cleans up on unmount", async () => {
    const user = userEvent.setup();
    const view = renderViewer();
    await screen.findByRole("button", { name: "Pause" });
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("8 B")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Wireframe" }));
    expect(engineState.instance.setWireframe).toHaveBeenCalledWith(true);
    await user.click(screen.getByRole("button", { name: "Reset view" }));
    expect(engineState.instance.resetView).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(engineState.instance.setPlaying).toHaveBeenCalledWith(false);
    await user.click(screen.getByRole("button", { name: "Animation clip" }));
    await user.click(await screen.findByRole("menuitemradio", { name: /Walk/ }));
    expect(engineState.instance.selectClip).toHaveBeenCalledWith(1);

    act(() => engineState.options?.onPick([1.23456, -0.0004, -2]));
    await user.click(screen.getByRole("button", { name: "Copy coordinates" }));
    expect(copyTextMock).toHaveBeenCalledWith("(1.235, 0.000, -2.000)");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
    expect(toastErrorMock).not.toHaveBeenCalled();

    view.unmount();
    expect(engineState.instance.dispose).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
  });

  it("clears the pick before Escape closes the actual preview from the copy button", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AttachmentPreviewModal
          source={{ kind: "url", url: "https://cdn.example.test/robot.glb", filename: "robot.glb" }}
          open
          onClose={onClose}
        />
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: "Pause" });
    act(() => engineState.options?.onPick([1, 2, 3]));
    const copyButton = screen.getByRole("button", { name: "Copy coordinates" });
    await user.click(copyButton);
    expect(copyButton).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(engineState.instance.clearPick).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lets pointerup reach document-level OrbitControls listeners", async () => {
    renderViewer();
    await screen.findByRole("button", { name: "Pause" });
    const listener = vi.fn();
    document.addEventListener("pointerup", listener);
    fireEvent.pointerUp(document.querySelector("canvas")!, { pointerId: 1 });
    expect(listener).toHaveBeenCalledTimes(1);
    document.removeEventListener("pointerup", listener);
  });

  it("focuses the stage for R, W and Space and records first interaction", async () => {
    const user = userEvent.setup();
    renderViewer();
    await screen.findByRole("button", { name: "Pause" });
    const canvas = document.querySelector("canvas")!;
    expect(canvas).toHaveFocus();
    await user.keyboard("w");
    expect(engineState.instance.setWireframe).toHaveBeenCalledWith(true);
    await user.keyboard("r");
    expect(engineState.instance.resetView).toHaveBeenCalledTimes(1);
    await user.keyboard(" ");
    expect(engineState.instance.setPlaying).toHaveBeenCalledWith(false);
    act(() => engineState.options?.onInteract());
    expect(screen.getByText("Left-drag to rotate").parentElement).toHaveAttribute("data-interacted", "true");
  });

  it("keeps picked coordinates when Escape closes the animation menu", async () => {
    const user = userEvent.setup();
    renderViewer();
    await screen.findByRole("button", { name: "Pause" });
    act(() => engineState.options?.onPick([0.1, 0.2, 0.3]));
    await user.click(screen.getByRole("button", { name: "Animation clip" }));
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(engineState.instance.clearPick).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.keyDown(document.querySelector("canvas")!, { key: "Escape" });
    expect(engineState.instance.clearPick).toHaveBeenCalledTimes(1);
  });

  it("does not start parsing bytes that arrive after unmount", async () => {
    const response = Promise.withResolvers<Response>();
    fetchMock.mockReturnValue(response.promise);
    const view = renderViewer();
    view.unmount();
    await act(async () => {
      response.resolve(new Response(Uint8Array.from([1, 2, 3])));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(engineState.instance.load).not.toHaveBeenCalled();
  });

  it("hides animation controls for a static model", async () => {
    engineState.instance.load.mockResolvedValue({ triangles: 3, clips: [] });
    renderViewer();
    expect(await screen.findByText("Static")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Animation clip" })).not.toBeInTheDocument();
  });

  it("shows the shared download fallback when bytes fail", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    renderViewer();
    expect(await screen.findByText("Couldn't load this 3D model.")).toBeInTheDocument();
    expect(engineState.instance.dispose).toHaveBeenCalledTimes(1);
  });
});
