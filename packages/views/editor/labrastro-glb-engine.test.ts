import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PerspectiveCamera, Vector3 } from "three";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { LabrastroGlbEngine, resetGlbOrbitControls } from "./labrastro-glb-engine";

const renderState = vi.hoisted(() => ({
  render: vi.fn(),
  camera: null as PerspectiveCamera | null,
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
      render(_scene: unknown, camera: PerspectiveCamera) {
        renderState.camera = camera;
        renderState.render();
      }
    },
    PMREMGenerator: class {
      fromScene() {
        return { texture: {}, dispose: vi.fn() };
      }
      dispose() {}
    },
  };
});

let rafId = 0;
let rafCallbacks = new Map<number, FrameRequestCallback>();
const engines: LabrastroGlbEngine[] = [];

function stepFrame(time: number): void {
  const callbacks = [...rafCallbacks.values()];
  rafCallbacks.clear();
  for (const callback of callbacks) callback(time);
}

function pointerEvent(type: string, x: number, y: number): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    isPrimary: { value: true },
  });
  return event;
}

function prepareCanvas(canvas: HTMLCanvasElement): void {
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
    setPointerCapture: { value: vi.fn() },
    releasePointerCapture: { value: vi.fn() },
  });
}

function createEngine() {
  const container = document.createElement("div");
  const canvas = document.createElement("canvas");
  const marker = document.createElement("div");
  Object.defineProperties(container, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  });
  prepareCanvas(canvas);
  container.append(canvas, marker);
  document.body.append(container);
  const onInteract = vi.fn();
  const engine = new LabrastroGlbEngine({
    canvas,
    container,
    marker,
    onPick: vi.fn(),
    onProgress: vi.fn(),
    onInteract,
  });
  engines.push(engine);
  return { engine, canvas, onInteract };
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

function requiredKtx2Glb(): ArrayBuffer {
  const binary = new Uint8Array(40);
  new Float32Array(binary.buffer, 0, 9).set([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  binary.set([0, 1, 2, 3], 36);
  return embeddedGlb({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
    images: [{ bufferView: 1, mimeType: "image/ktx2" }],
    buffers: [{ byteLength: 40 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 4 },
    ],
    accessors: [{
      bufferView: 0,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [-1, 0, 0],
      max: [1, 1, 0],
    }],
    extensionsUsed: ["KHR_texture_basisu"],
    extensionsRequired: ["KHR_texture_basisu"],
  }, binary);
}

beforeEach(() => {
  rafId = 0;
  rafCallbacks = new Map();
  renderState.render.mockReset();
  renderState.camera = null;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    rafId += 1;
    rafCallbacks.set(rafId, callback);
    return rafId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => rafCallbacks.delete(id));
});

afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GLB engine interaction regressions", () => {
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

  it("clears residual orbit and pan deltas when resetting the camera", () => {
    const canvas = document.createElement("canvas");
    prepareCanvas(canvas);
    document.body.append(canvas);
    const camera = new PerspectiveCamera(40, 1, 0.01, 100);
    camera.position.set(0, 0, 5);
    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.saveState();
    canvas.dispatchEvent(pointerEvent("pointerdown", 100, 100));
    document.dispatchEvent(pointerEvent("pointermove", 200, 100));
    document.dispatchEvent(pointerEvent("pointerup", 200, 100));
    for (let frame = 0; frame < 12; frame += 1) controls.update();

    resetGlbOrbitControls(controls);
    expect(camera.position.distanceTo(new Vector3(0, 0, 5))).toBeLessThan(1e-8);
    expect(controls.target.length()).toBe(0);
    const position = camera.position.clone();
    for (let frame = 0; frame < 120; frame += 1) controls.update();
    expect(camera.position.equals(position)).toBe(true);
    controls.dispose();
  });

  it("rejects a required KTX2 texture that fails to decode", async () => {
    const { engine } = createEngine();
    vi.spyOn(KTX2Loader.prototype, "parse").mockImplementation((_buffer, _onLoad, onError) => {
      onError?.(new Error("corrupt texture"));
    });
    await expect(engine.load(requiredKtx2Glb())).rejects.toThrow("corrupt texture");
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
});
