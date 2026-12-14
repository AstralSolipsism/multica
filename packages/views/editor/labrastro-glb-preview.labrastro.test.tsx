import { Profiler, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileLoader, GridHelper, Raycaster, SkinnedMesh } from "three";
import type { BufferGeometry, Camera, Material, Mesh, PerspectiveCamera, Scene } from "three";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { ApiError } from "@multica/core/api/client";
import { configStore } from "@multica/core/config";
import LabrastroGlbViewer from "./labrastro-glb-viewer";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { __resetInlineMediaBlobCacheForTests } from "./hooks/use-inline-media-url";
import type * as GlbEngineModule from "./labrastro-glb-engine";
import type { GlbModelInfo, GlbPoint } from "./labrastro-glb-engine";

const {
  apiMocks,
  copyTextMock,
  toastErrorMock,
  fetchMock,
  engineState,
  renderState,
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
      onProgress: (fraction: number) => void;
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
  renderState: {
    render: vi.fn(),
    camera: null as PerspectiveCamera | null,
    scene: null as Scene | null,
  },
}));

vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    WebGLRenderer: class {
      extensions = { has: () => false, get: () => null };
      outputColorSpace = "";
      toneMapping = 0;
      toneMappingExposure = 1;
      setClearColor() {}
      setPixelRatio() {}
      setSize() {}
      dispose() {}
      render(scene: Scene, camera: Camera) {
        renderState.scene = scene;
        renderState.camera = camera as PerspectiveCamera;
        renderState.render();
      }
    },
    PMREMGenerator: class {
      fromScene() { return { texture: {}, dispose: vi.fn() }; }
      dispose() {}
    },
  };
});
vi.mock("@multica/core/api", () => ({ api: apiMocks }));
vi.mock("@multica/ui/lib/clipboard", () => ({ copyText: copyTextMock }));
vi.mock("sonner", () => ({ toast: { error: toastErrorMock } }));
vi.mock("../navigation", () => ({
  useNavigation: () => ({
    push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/issues",
    searchParams: new URLSearchParams(), hash: "",
    getShareableUrl: (path: string) => path,
  }),
}));
vi.mock("../i18n", () => ({
  useT: () => ({
    t: (selector: (resources: Record<string, Record<string, string>>) => string) => selector({
      image: { download: "Download" },
      attachment: {
        copy_failed: "Copy failed",
        glb_reset_view: "Reset view", glb_wireframe: "Wireframe",
        glb_play: "Play", glb_pause: "Pause", glb_animation_clip: "Animation clip",
        glb_triangles: "tris", glb_clips: "clips", glb_static: "Static",
        glb_copy_coordinates: "Copy coordinates", glb_copied: "Copied",
        glb_clear_pick: "Clear selected point", glb_canvas_label: "3D model viewport",
        glb_hint_rotate: "Left-drag to rotate", glb_hint_zoom: "Scroll to zoom",
        glb_hint_pan: "Right-drag to pan", glb_hint_pick: "Click the model to pick coordinates",
        glb_hint_touch: "Touch controls", glb_playing: "Playing", glb_paused: "Paused",
        glb_preview_failed: "Couldn't load this 3D model.", glb_webgl_unavailable: "WebGL is unavailable.",
      },
    }),
  }),
}));
vi.mock("./labrastro-glb-engine", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    LabrastroGlbEngine: class {
      constructor(options: NonNullable<typeof engineState.options>) { engineState.options = options; }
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

const actualGlbModule = await vi.importActual<typeof GlbEngineModule>("./labrastro-glb-engine");
const RealGlbEngine = actualGlbModule.LabrastroGlbEngine;
const engines: InstanceType<typeof RealGlbEngine>[] = [];
const engineContainers: HTMLElement[] = [];
const queryClients: QueryClient[] = [];
let rafId = 0;
let rafCallbacks = new Map<number, FrameRequestCallback>();

function stepFrame(time: number): void {
  const callbacks = [...rafCallbacks.values()];
  rafCallbacks.clear();
  for (const callback of callbacks) callback(time);
}

function pointerEvent(type: string, x: number, y: number): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
  return event;
}

function prepareCanvas(canvas: HTMLCanvasElement): void {
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 }, clientHeight: { value: 600 },
    setPointerCapture: { value: vi.fn() }, releasePointerCapture: { value: vi.fn() },
    getBoundingClientRect: { value: () => ({ left: 0, top: 0, width: 800, height: 600 }) },
  });
}

function createEngine() {
  const container = document.createElement("div");
  const canvas = document.createElement("canvas");
  const marker = document.createElement("div");
  Object.defineProperties(container, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  prepareCanvas(canvas);
  container.append(canvas, marker);
  document.body.append(container);
  const onPick = vi.fn(); const onProgress = vi.fn(); const onInteract = vi.fn();
  const engine = new RealGlbEngine({
    canvas, container, marker, onPick, onProgress, onInteract,
  });
  engines.push(engine);
  engineContainers.push(container);
  return { engine, canvas, marker, onPick, onProgress, onInteract };
}

function embeddedGlb(json: object, binary: Uint8Array): ArrayBuffer {
  const source = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = Math.ceil(source.length / 4) * 4;
  const binaryLength = Math.ceil(binary.length / 4) * 4;
  const buffer = new ArrayBuffer(20 + jsonLength + 8 + binaryLength);
  const view = new DataView(buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, buffer.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  const jsonBytes = new Uint8Array(buffer, 20, jsonLength);
  jsonBytes.fill(0x20);
  jsonBytes.set(source);
  view.setUint32(20 + jsonLength, binaryLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  new Uint8Array(buffer, 28 + jsonLength, binaryLength).set(binary);
  return buffer;
}

function modelGlb(external?: "buffer" | "image", imageUri = "https://files.example.test/texture.png"): ArrayBuffer {
  const binary = new Uint8Array(40);
  new Float32Array(binary.buffer, 0, 9).set([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  binary.set([0, 1, 2, 3], 36);
  return embeddedGlb({
    asset: { version: "2.0" }, scene: 0,
    scenes: [{ nodes: [0, 1] }], nodes: [{ mesh: 0 }, { mesh: 0 }],
    meshes: [{ primitives: [{
      attributes: { POSITION: 0 },
      ...(external === "image" ? { material: 0 } : {}),
    }] }],
    ...(external === "image" ? {
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }], images: [{ uri: imageUri }],
    } : {}),
    buffers: [{ byteLength: 40, ...(external === "buffer" ? { uri: "basis_transcoder.evil.wasm" } : {}) }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 4 },
    ],
    accessors: [{
      bufferView: 0, componentType: 5126, count: 3, type: "VEC3",
      min: [-1, 0, 0], max: [1, 1, 0],
    }, {
      bufferView: 1, componentType: 5123, count: 3, type: "SCALAR",
    }],
  }, binary);
}

function requiredKtx2Glb(externalUri?: string): ArrayBuffer {
  const binary = new Uint8Array(40);
  new Float32Array(binary.buffer, 0, 9).set([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  binary.set([0, 1, 2, 3], 36);
  return embeddedGlb({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
    images: [externalUri ? { uri: externalUri, mimeType: "image/ktx2" } : { bufferView: 1, mimeType: "image/ktx2" }],
    buffers: [{ byteLength: 40 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 4 },
    ],
    accessors: [{
      bufferView: 0, componentType: 5126, count: 3, type: "VEC3",
      min: [-1, 0, 0], max: [1, 1, 0],
    }],
    extensionsUsed: ["KHR_texture_basisu"], extensionsRequired: ["KHR_texture_basisu"],
  }, binary);
}

function skinnedAnimatedGlb(): ArrayBuffer {
  const binary = new Uint8Array(96);
  new Float32Array(binary.buffer, 0, 9).set([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  binary.set([0, 1, 2, 3], 36);
  binary.set([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0], 52);
  new Float32Array(binary.buffer, 64, 2).set([0, 1]);
  new Float32Array(binary.buffer, 72, 6).set([0, 0, 0, 0, 1, 0]);
  return embeddedGlb({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0, skin: 0 }, {}], skins: [{ joints: [1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3 } }] }],
    buffers: [{ byteLength: 96 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 4 },
      { buffer: 0, byteOffset: 40, byteLength: 12 },
      { buffer: 0, byteOffset: 52, byteLength: 12 },
      { buffer: 0, byteOffset: 64, byteLength: 8 },
      { buffer: 0, byteOffset: 72, byteLength: 24 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [-1, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      { bufferView: 2, componentType: 5121, count: 3, type: "VEC4" },
      { bufferView: 3, componentType: 5121, count: 3, type: "VEC4", normalized: true },
      { bufferView: 4, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
      { bufferView: 5, componentType: 5126, count: 2, type: "VEC3" },
    ],
    animations: [{ name: "Idle", samplers: [{ input: 4, output: 5 }], channels: [{ sampler: 0, target: { node: 1, path: "translation" } }] }],
  }, binary);
}

function queryClient(): QueryClient {
  const client = new QueryClient();
  queryClients.push(client);
  return client;
}

function withQuery(children: ReactNode, client = queryClient()) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderViewer(
  props: Partial<Parameters<typeof LabrastroGlbViewer>[0]> = {},
  client = queryClient(),
) {
  return render(withQuery(
    <LabrastroGlbViewer
      filename="robot.glb" mediaUrl="https://cdn.example.test/robot.glb"
      attachmentId={null} workspaceId={null} metadataSource="workspace"
      loading={<div>Loading preview</div>}
      renderFallback={(message) => <div>{message}</div>}
      {...props}
    />, client,
  ));
}

beforeEach(() => {
  rafId = 0;
  rafCallbacks = new Map();
  renderState.render.mockReset();
  renderState.camera = null;
  renderState.scene = null;
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(
    new Response(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])),
  ));
  copyTextMock.mockClear().mockResolvedValue(true);
  toastErrorMock.mockReset();
  for (const mock of Object.values(apiMocks)) mock.mockReset();
  apiMocks.getBaseUrl.mockReturnValue("");
  engineState.options = null;
  for (const mock of Object.values(engineState.instance)) mock.mockReset();
  engineState.instance.clearPick.mockImplementation(() => engineState.options?.onPick(null));
  engineState.instance.selectClip.mockImplementation(() => engineState.options?.onProgress(0));
  engineState.instance.load.mockResolvedValue({
    triangles: 12,
    clips: [{ name: "Idle", duration: 1.5 }, { name: "Walk", duration: 2 }],
  } satisfies GlbModelInfo);
});

afterEach(() => {
  __resetInlineMediaBlobCacheForTests();
  for (const engine of engines.splice(0)) engine.dispose();
  for (const container of engineContainers.splice(0)) container.remove();
  for (const client of queryClients.splice(0)) client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GLB engine", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      rafCallbacks.set(++rafId, callback);
      return rafId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => rafCallbacks.delete(id));
  });

  it("loads embedded geometry with a neutral GridHelper and releases resources once", async () => {
    const { engine } = createEngine();
    await expect(engine.load(modelGlb())).resolves.toMatchObject({ triangles: 2, clips: [] });
    stepFrame(0);
    const scene = renderState.scene!;
    const grid = scene.children.find((child) => child instanceof GridHelper) as GridHelper;
    expect(grid.position.y).toBe(0);
    expect(grid.material.transparent).toBe(true);
    expect(grid.material.depthWrite).toBe(false);
    const geometries = new Set<BufferGeometry>();
    const materials = new Set<Material>();
    scene.traverse((object) => {
      const mesh = object as Mesh;
      if (mesh.geometry) geometries.add(mesh.geometry);
      if (mesh.material) {
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
      }
    });
    const geometrySpies = [...geometries].map((geometry) => vi.spyOn(geometry, "dispose"));
    const materialSpies = [...materials].map((material) => vi.spyOn(material, "dispose"));
    engine.dispose();
    for (const spy of [...geometrySpies, ...materialSpies]) expect(spy).toHaveBeenCalledTimes(1);
  });

  it.each(["buffer", "image"] as const)("rejects an external %s without fetching it", async (external) => {
    const { engine } = createEngine();
    await expect(engine.load(modelGlb(external))).rejects.toThrow("External GLB resources");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed external image URI instead of dropping its texture", async () => {
    const { engine } = createEngine();
    await expect(engine.load(modelGlb("image", "http://[::1"))).rejects.toThrow("External GLB resources");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an external KTX2 texture without fetching it", async () => {
    const { engine } = createEngine();
    await expect(engine.load(requiredKtx2Glb("https://files.example.test/texture.ktx2"))).rejects.toThrow("External GLB resources");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a required KTX2 texture that fails to decode", async () => {
    const { engine } = createEngine();
    vi.spyOn(KTX2Loader.prototype, "parse").mockImplementation((_buffer, _onLoad, onError) => {
      onError?.(new Error("corrupt texture"));
    });
    await expect(engine.load(requiredKtx2Glb())).rejects.toThrow("corrupt texture");
  });

  it("normalizes CDN-prefixed transcoder assets to the web application origin", async () => {
    const { engine } = createEngine();
    const urls: string[] = [];
    vi.spyOn(FileLoader.prototype, "loadAsync").mockImplementation(function (this: FileLoader, url) {
      const wasm = String(url).endsWith(".wasm");
      const resolved = this.manager.resolveURL(
        `https://assets.example.test/_next/static/media/basis_transcoder.abc.${wasm ? "wasm" : "js"}`,
      );
      urls.push(resolved);
      return Promise.reject(new Error("stop before workers"));
    });
    vi.spyOn(KTX2Loader.prototype, "parse").mockImplementation(function (this: KTX2Loader, _buffer, _onLoad, onError) {
      void this.init().catch(onError);
    });
    await expect(engine.load(requiredKtx2Glb())).rejects.toThrow("stop before workers");
    expect(urls).toEqual([
      `${window.location.origin}/_next/static/media/basis_transcoder.abc.js`,
      `${window.location.origin}/_next/static/media/basis_transcoder.abc.wasm`,
    ]);
  });

  it("keeps packaged transcoder assets on Electron file URLs", async () => {
    const { engine } = createEngine();
    vi.stubGlobal("window", { location: { protocol: "file:", href: "file:///opt/Labrastro/renderer/index.html" } });
    const urls: string[] = [];
    vi.spyOn(FileLoader.prototype, "loadAsync").mockImplementation(function (this: FileLoader, url) {
      const wasm = String(url).endsWith(".wasm");
      const asset = `file:///opt/Labrastro/renderer/assets/basis_transcoder-abc.${wasm ? "wasm" : "js"}`;
      urls.push(this.manager.resolveURL(asset));
      return Promise.reject(new Error("stop before workers"));
    });
    vi.spyOn(KTX2Loader.prototype, "parse").mockImplementation(function (this: KTX2Loader, _buffer, _onLoad, onError) {
      void this.init().catch(onError);
    });
    await expect(engine.load(requiredKtx2Glb())).rejects.toThrow("stop before workers");
    expect(urls).toEqual([
      "file:///opt/Labrastro/renderer/assets/basis_transcoder-abc.js",
      "file:///opt/Labrastro/renderer/assets/basis_transcoder-abc.wasm",
    ]);
  });

  it("does not initialize a transcoder after engine disposal", async () => {
    const { engine } = createEngine();
    const init = vi.spyOn(KTX2Loader.prototype, "init");
    vi.spyOn(KTX2Loader.prototype, "parse").mockImplementation(function (this: KTX2Loader, _buffer, _onLoad, onError) {
      void this.init().catch(onError);
    });
    const loading = engine.load(requiredKtx2Glb());
    engine.dispose();
    await expect(loading).rejects.toMatchObject({ name: "AbortError" });
    expect(init).not.toHaveBeenCalled();
  });

  it("picks a real skinned surface once without per-frame bounds or occlusion work", async () => {
    const { engine, canvas, marker, onPick, onProgress } = createEngine();
    const bounds = vi.spyOn(SkinnedMesh.prototype, "computeBoundingBox");
    await engine.load(skinnedAnimatedGlb());
    stepFrame(0);
    bounds.mockClear();
    const rays = vi.spyOn(Raycaster.prototype, "intersectObject");
    const batchRays = vi.spyOn(Raycaster.prototype, "intersectObjects");
    canvas.dispatchEvent(pointerEvent("pointerdown", 400, 300));
    canvas.dispatchEvent(pointerEvent("pointerup", 400, 300));
    expect(onPick).toHaveBeenCalledTimes(1);
    const point = onPick.mock.calls[0]?.[0] as GlbPoint;
    expect(point).toHaveLength(3);
    expect(point.every(Number.isFinite)).toBe(true);
    expect(bounds).toHaveBeenCalledTimes(1);
    expect(rays.mock.calls.length + batchRays.mock.calls.length).toBe(1);
    expect(marker.hidden).toBe(false);
    expect(marker.style.transform).toContain("translate(");
    for (let frame = 1; frame <= 30; frame += 1) stepFrame(frame * 16.67);
    expect(onProgress.mock.calls.at(-1)?.[0]).toBeGreaterThan(0);
    expect(bounds).toHaveBeenCalledTimes(1);
    expect(rays.mock.calls.length + batchRays.mock.calls.length).toBe(1);
  });

  it("settles after real OrbitControls receives pointerup", () => {
    const { canvas, onInteract } = createEngine();
    stepFrame(0);
    const camera = renderState.camera!;
    camera.position.set(0, 0, 5);
    canvas.dispatchEvent(pointerEvent("pointerdown", 100, 100));
    document.dispatchEvent(pointerEvent("pointermove", 180, 100));
    document.dispatchEvent(pointerEvent("pointerup", 180, 100));
    expect(onInteract).toHaveBeenCalledTimes(1);
    for (let frame = 1; frame <= 120; frame += 1) stepFrame(frame * 16.67);
    expect(rafCallbacks.size).toBe(0);
    const renderCount = renderState.render.mock.calls.length;
    const position = camera.position.clone();
    stepFrame(3000);
    expect(renderState.render).toHaveBeenCalledTimes(renderCount);
    expect(camera.position.equals(position)).toBe(true);
  });

  it("does not report animation progress while paused", async () => {
    const { engine, onProgress } = createEngine();
    await engine.load(skinnedAnimatedGlb());
    stepFrame(0);
    engine.setPlaying(false);
    onProgress.mockClear();
    stepFrame(16.67);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("clears residual orbit and pan deltas through public view reset", async () => {
    const { engine, canvas } = createEngine();
    await engine.load(modelGlb());
    stepFrame(0);
    const camera = renderState.camera!;
    const home = camera.position.clone();
    canvas.dispatchEvent(pointerEvent("pointerdown", 100, 100));
    document.dispatchEvent(pointerEvent("pointermove", 200, 100));
    document.dispatchEvent(pointerEvent("pointerup", 200, 100));
    for (let frame = 1; frame <= 12; frame += 1) stepFrame(frame * 16.67);
    engine.resetView();
    expect(camera.position.distanceTo(home)).toBeLessThan(1e-8);
    const position = camera.position.clone();
    for (let frame = 1; frame <= 120; frame += 1) stepFrame(1000 + frame * 16.67);
    expect(camera.position.distanceTo(position)).toBeLessThan(1e-8);
  });
});

describe("GLB viewer", () => {
  it("drives controls, copies picked coordinates and cleans up on unmount", async () => {
    const user = userEvent.setup();
    const view = renderViewer();
    await screen.findByRole("button", { name: "Pause" });
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.queryByText("8 B")).not.toBeInTheDocument();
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
  });

  it("writes animation progress to the DOM without a React render or seconds ticker", async () => {
    const onRender = vi.fn();
    render(withQuery(
      <Profiler id="glb" onRender={onRender}>
        <LabrastroGlbViewer
          filename="robot.glb" mediaUrl="https://cdn.example.test/robot.glb"
          attachmentId={null} workspaceId={null} metadataSource="workspace"
          loading={<div>Loading</div>} renderFallback={(message) => <div>{message}</div>}
        />
      </Profiler>,
    ));
    await screen.findByRole("button", { name: "Pause" });
    const progress = screen.getByRole("progressbar", { name: "Idle" });
    onRender.mockClear();
    act(() => engineState.options?.onProgress(0.4));
    expect(progress).toHaveAttribute("aria-valuenow", "0.4");
    expect(progress.firstElementChild).toHaveStyle({ transform: "scaleX(0.4)" });
    const setAttribute = vi.spyOn(progress, "setAttribute");
    act(() => engineState.options?.onProgress(0.40001));
    expect(progress).toHaveAttribute("aria-valuenow", "0.4");
    expect(setAttribute).not.toHaveBeenCalled();
    expect(onRender).not.toHaveBeenCalled();
    expect(screen.queryByText(/\/ 1\.5s/)).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Animation clip" }));
    await user.click(await screen.findByRole("menuitemradio", { name: /Walk/ }));
    expect(progress.firstElementChild).toHaveStyle({ transform: "scaleX(0)" });
  });

  it("clears the pick before Escape closes the actual preview from the copy button", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(withQuery(
      <AttachmentPreviewModal
        source={{ kind: "url", url: "https://cdn.example.test/robot.glb", filename: "robot.glb" }}
        open onClose={onClose}
      />,
    ));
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
    expect(document.querySelector("canvas")).toHaveFocus();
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

  it("does not construct an engine for bytes that arrive after unmount", async () => {
    const response = Promise.withResolvers<Response>();
    fetchMock.mockReturnValue(response.promise);
    const view = renderViewer();
    const signal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      response.resolve(new Response(Uint8Array.from([1, 2, 3])));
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

  it("retries a transient byte failure once", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    renderViewer();
    expect(await screen.findByRole("button", { name: "Pause" }, { timeout: 3000 })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a permanent byte failure", async () => {
    fetchMock.mockResolvedValue(new Response("missing", { status: 404 }));
    renderViewer();
    expect(await screen.findByText("Couldn't load this 3D model.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses workspace metadata and reopens proxy bytes from the query cache", async () => {
    apiMocks.getAttachment.mockResolvedValue({ id: "att-1", download_url: "/api/attachments/att-1/download" });
    apiMocks.getAttachmentBlob.mockResolvedValue(new Blob([Uint8Array.from([1, 2, 3])]));
    const client = queryClient();
    const props = {
      attachmentId: "att-1", workspaceId: "workspace-1",
      mediaUrl: "/api/attachments/att-1/download", metadataSource: "workspace" as const,
    };
    const first = renderViewer(props, client);
    await screen.findByRole("button", { name: "Pause" });
    first.unmount();
    renderViewer(props, client);
    await screen.findByRole("button", { name: "Pause" });
    expect(apiMocks.getAttachment).toHaveBeenCalledWith("att-1", { workspaceId: "workspace-1" });
    expect(apiMocks.getAttachment).toHaveBeenCalledTimes(1);
    expect(apiMocks.getAttachmentBlob).toHaveBeenCalledTimes(1);
    expect(apiMocks.getAttachmentBlob.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("withholds cached bytes during reauthorization and fails closed on 403", async () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const signed = "https://cdn.example.test/signed/robot.glb";
    apiMocks.getAttachmentForDownload.mockResolvedValue({ id, download_url: signed });
    const client = queryClient();
    const props = {
      attachmentId: id, workspaceId: null, mediaUrl: "/api/attachments/11111111-2222-3333-4444-555555555555/download",
      metadataSource: "markdown-link" as const,
    };
    const first = renderViewer(props, client);
    await screen.findByRole("button", { name: "Pause" });
    first.unmount();
    engineState.instance.load.mockClear();
    client.removeQueries({ queryKey: ["attachment-inline-resign", id, "markdown-link"] });
    const authorization = Promise.withResolvers<unknown>();
    apiMocks.getAttachmentForDownload.mockReturnValue(authorization.promise);
    renderViewer(props, client);
    await waitFor(() => expect(apiMocks.getAttachmentForDownload).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading preview")).toBeInTheDocument();
    expect(engineState.instance.load).not.toHaveBeenCalled();
    await act(async () => {
      authorization.reject(new ApiError("denied", 403, "Forbidden"));
      await authorization.promise.catch(() => {});
    });
    expect(await screen.findByText("Couldn't load this 3D model.")).toBeInTheDocument();
    expect(engineState.instance.load).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("authorizes a CDN-only cross-workspace URL through markdown-link metadata", async () => {
    const previousDomain = configStore.getState().cdnDomain;
    configStore.setState({ cdnDomain: "cdn.example.test" });
    const id = "11111111-2222-3333-4444-555555555555";
    const url = `https://cdn.example.test/workspaces/aaaaaaaa-2222-3333-4444-555555555555/${id}.glb`;
    apiMocks.getAttachmentForDownload.mockResolvedValue({ id, download_url: "https://signed.example.test/robot.glb" });
    try {
      render(withQuery(<AttachmentPreviewModal source={{ kind: "url", url, filename: "robot.glb" }} open onClose={() => {}} />));
      expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
      expect(apiMocks.getAttachmentForDownload).toHaveBeenCalledWith(id);
      expect(apiMocks.getAttachment).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith("https://signed.example.test/robot.glb", { signal: expect.any(AbortSignal) });
    } finally {
      cleanup();
      configStore.setState({ cdnDomain: previousDomain });
    }
  });

  it("uses markdown-link metadata and a signed external URL without authenticated bytes", async () => {
    apiMocks.getAttachmentForDownload.mockResolvedValue({
      id: "att-1", download_url: "https://cdn.example.test/signed/robot.glb",
    });
    renderViewer({
      attachmentId: "att-1", mediaUrl: "/api/attachments/att-1/download", metadataSource: "markdown-link",
    });
    await screen.findByRole("button", { name: "Pause" });
    expect(apiMocks.getAttachmentForDownload).toHaveBeenCalledWith("att-1");
    expect(apiMocks.getAttachment).not.toHaveBeenCalled();
    expect(apiMocks.getAttachmentBlob).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("https://cdn.example.test/signed/robot.glb", {
      signal: expect.any(AbortSignal),
    });
  });
});

describe("GLB preview lazy boundary", () => {
  it("does not load the viewer module until a GLB preview is rendered", async () => {
    vi.resetModules();
    const viewerModuleLoaded = vi.fn();
    vi.doMock("./labrastro-glb-viewer", () => {
      viewerModuleLoaded();
      return { default: () => <div>Lazy viewer loaded</div> };
    });
    // Module evaluation timing is the behavior under test; a static import cannot assert it.
    const { LabrastroGlbPreview } = await import("./labrastro-glb-preview");
    expect(viewerModuleLoaded).not.toHaveBeenCalled();
    render(
      <LabrastroGlbPreview
        filename="robot.glb" mediaUrl="https://cdn.example.test/robot.glb"
        attachmentId={null} workspaceId={null} metadataSource="workspace"
        loading={<div>Loading preview</div>} renderFallback={(message) => <div>{message}</div>}
      />,
    );
    expect(await screen.findByText("Lazy viewer loaded")).toBeInTheDocument();
    expect(viewerModuleLoaded).toHaveBeenCalledTimes(1);
    vi.doUnmock("./labrastro-glb-viewer");
  });
});
