import {
  ACESFilmicToneMapping,
  AnimationMixer,
  Box3,
  CanvasTexture,
  DirectionalLight,
  Float32BufferAttribute,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
  type AnimationAction,
  type AnimationClip,
  type BufferGeometry,
  type CompressedTexture,
  type InterleavedBufferAttribute,
  type Material,
  type Object3D,
  type SkinnedMesh,
  type Texture,
  type WebGLRenderTarget,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

export type GlbPoint = [number, number, number];

interface GlbPointerUpState {
  start: { id: number; x: number; y: number } | null;
  pointerId: number;
  clientX: number;
  clientY: number;
  singlePointer: boolean;
  blocked: boolean;
  moved: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export function isGlbSurfaceClick(state: GlbPointerUpState): boolean {
  return !!state.start && state.start.id === state.pointerId &&
    state.singlePointer && !state.blocked && !state.moved &&
    !state.shiftKey && !state.ctrlKey && !state.altKey && !state.metaKey &&
    Math.hypot(state.clientX - state.start.x, state.clientY - state.start.y) < 4;
}

export interface GlbClipInfo {
  name: string;
  duration: number;
}

export interface GlbModelInfo {
  triangles: number;
  clips: GlbClipInfo[];
}

interface GlbEngineOptions {
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  marker: HTMLElement;
  onPick: (point: GlbPoint | null) => void;
  onProgress: (time: number, duration: number) => void;
  onInteract: () => void;
}

type WireframeMaterial = Material & { wireframe?: boolean };

class GlbKTX2Loader extends KTX2Loader {
  failure: Error | null = null;
  private disposed = false;

  override init(): Promise<void> {
    // A late texture task must not create workers after teardown.
    if (this.disposed) {
      return Promise.reject(new DOMException("The GLB preview was cancelled.", "AbortError"));
    }
    return super.init();
  }

  override dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.transcoderPending;
    if (pending) {
      // An initialized loader releases its workers after the pending transcode settles.
      void pending.catch(() => {}).finally(() => super.dispose());
    }
  }

  override parse(
    buffer: ArrayBuffer,
    onLoad?: (texture: CompressedTexture) => void,
    onError?: (error: unknown) => void,
  ): void {
    super.parse(buffer, onLoad, (error) => {
      const failure = error instanceof Error
        ? error
        : new Error("Couldn't decode the KTX2 texture.");
      this.failure = failure;
      onError?.(failure);
    });
  }
}

export function formatGlbCoordinate(value: number): string {
  return (Math.abs(value) < 0.0005 ? 0 : value).toFixed(3);
}

export function formatGlbCoordinates(point: GlbPoint): string {
  return `(${point.map(formatGlbCoordinate).join(", ")})`;
}

export function getGlbTranscoderPath(
  location: Pick<Location, "protocol" | "origin" | "href"> = window.location,
): string {
  return location.protocol === "file:"
    ? new URL("basis/", location.href).href
    : new URL("/basis/", location.origin).href;
}

export function assertSelfContainedGlb(buffer: ArrayBuffer): void {
  if (buffer.byteLength < 20) throw new Error("Invalid GLB header.");
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error("Invalid GLB header.");
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLength > buffer.byteLength) {
    throw new Error("Invalid GLB JSON chunk.");
  }
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength))) as {
    buffers?: Array<{ uri?: string }>;
    images?: Array<{ uri?: string }>;
  };
  const external = [...(json.buffers ?? []), ...(json.images ?? [])]
    .some((resource) => resource.uri !== undefined && !/^data:/i.test(resource.uri));
  if (external) {
    throw new Error("External GLB buffers and images are not supported in attachment preview.");
  }
}

export function refreshGlbSkinnedBounds(root: Object3D): void {
  root.traverse((object) => {
    const mesh = object as SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
  });
}

export function resetGlbOrbitControls(controls: OrbitControls): void {
  const damping = controls.enableDamping;
  // One non-damped update consumes and clears Three's private residual deltas.
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = damping;
  controls.reset();
}

export function prepareGlbGeometryForWireframe(geometry: BufferGeometry): void {
  const position = geometry.getAttribute("position") as InterleavedBufferAttribute;
  if (geometry.index !== null || !position.isInterleavedBufferAttribute) return;

  // Three r187 derives non-indexed wireframe triangles from position.array.length.
  // Interleaved positions point at the whole vertex buffer, which produces
  // out-of-range line indices. Pack only this attribute; textures and skin stay shared.
  const packed = new Float32BufferAttribute(position.count * 3, 3);
  for (let index = 0; index < position.count; index += 1) {
    packed.setXYZ(index, position.getX(index), position.getY(index), position.getZ(index));
  }
  geometry.setAttribute("position", packed);
}

export function countGlbTriangles(root: Object3D): number {
  let triangles = 0;
  root.traverse((object) => {
    if (!(object as Mesh).isMesh) return;
    const geometry = (object as Mesh).geometry;
    const count = geometry.index?.count ?? geometry.getAttribute("position")?.count ?? 0;
    triangles += count / 3;
  });
  return Math.floor(triangles);
}

export function disposeGlbObject(root: Object3D): void {
  const geometries = new Set<{ dispose: () => void }>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();

  root.traverse((object) => {
    const mesh = object as Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    if (!mesh.material) return;
    const objectMaterials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of objectMaterials) {
      materials.add(material);
      for (const value of Object.values(material)) {
        if ((value as Texture | null)?.isTexture) textures.add(value as Texture);
      }
    }
  });

  for (const texture of textures) texture.dispose();
  for (const material of materials) material.dispose();
  for (const geometry of geometries) geometry.dispose();
}

export class LabrastroGlbEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly container: HTMLElement;
  private readonly marker: HTMLElement;
  private readonly onPick: GlbEngineOptions["onPick"];
  private readonly onProgress: GlbEngineOptions["onProgress"];
  private readonly onInteract: GlbEngineOptions["onInteract"];
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(40, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;
  private readonly environmentTarget: WebGLRenderTarget;
  private readonly eventAbort = new AbortController();
  private readonly raycaster = new Raycaster();
  private readonly pointerNDC = new Vector2();
  private readonly projectedPoint = new Vector3();
  private readonly occlusionVector = new Vector3();
  private readonly homeBounds = new Box3();
  private readonly materials = new Map<WireframeMaterial, boolean>();
  private readonly activePointers = new Set<number>();
  private readonly keyLight = new DirectionalLight(0xffffff, 2.2);

  private ktx2: GlbKTX2Loader | null = null;
  private model: Object3D | null = null;
  private mixer: AnimationMixer | null = null;
  private action: AnimationAction | null = null;
  private clips: AnimationClip[] = [];
  private frameId: number | null = null;
  private lastFrame = 0;
  private lastProgress = 0;
  private lastOcclusionCheck = 0;
  private sceneRadius = 1;
  private dirty = true;
  private interacting = false;
  private playing = false;
  private disposed = false;
  private pickPoint: Vector3 | null = null;
  private pointerStart: { id: number; x: number; y: number } | null = null;
  private gestureBlocked = false;
  private gestureMoved = false;

  constructor(options: GlbEngineOptions) {
    this.canvas = options.canvas;
    this.container = options.container;
    this.marker = options.marker;
    this.onPick = options.onPick;
    this.onProgress = options.onProgress;
    this.onInteract = options.onInteract;

    this.renderer = new WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;

    const pmrem = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.environmentTarget = pmrem.fromScene(room, 0.04);
    this.scene.environment = this.environmentTarget.texture;
    room.dispose();
    pmrem.dispose();
    this.scene.add(this.keyLight, this.keyLight.target);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener("change", this.invalidate);
    this.controls.addEventListener("start", this.handleControlStart);
    this.controls.addEventListener("end", this.handleControlEnd);

    const listenerOptions = { signal: this.eventAbort.signal };
    this.canvas.addEventListener("pointerdown", this.handlePointerDown, listenerOptions);
    this.canvas.addEventListener("pointermove", this.handlePointerMove, listenerOptions);
    this.canvas.addEventListener("pointerup", this.handlePointerUp, listenerOptions);
    this.canvas.addEventListener("pointercancel", this.handlePointerCancel, listenerOptions);

    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(this.container);
    this.resize();
  }

  async load(buffer: ArrayBuffer): Promise<GlbModelInfo> {
    if (this.disposed) throw new DOMException("The GLB preview was cancelled.", "AbortError");
    assertSelfContainedGlb(buffer);
    const ktx2 = new GlbKTX2Loader()
      .setTranscoderPath(getGlbTranscoderPath())
      .setWorkerLimit(1)
      .detectSupport(this.renderer);
    this.ktx2 = ktx2;
    const loader = new GLTFLoader().setKTX2Loader(ktx2);

    const { promise, resolve, reject } = Promise.withResolvers<GlbModelInfo>();
    loader.parse(buffer, "", (gltf) => {
        if (this.disposed) {
          disposeGlbObject(gltf.scene);
          reject(new DOMException("The GLB preview was cancelled.", "AbortError"));
          return;
        }

        try {
          if (ktx2.failure) throw ktx2.failure;
          this.model = gltf.scene;
          this.scene.add(gltf.scene);
          gltf.scene.traverse((object) => {
            const mesh = object as Mesh;
            if (!mesh.isMesh) return;
            prepareGlbGeometryForWireframe(mesh.geometry);
            const objectMaterials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const material of objectMaterials) {
              const wireframeMaterial = material as WireframeMaterial;
              if ("wireframe" in wireframeMaterial && !this.materials.has(wireframeMaterial)) {
                this.materials.set(wireframeMaterial, wireframeMaterial.wireframe ?? false);
              }
            }
          });

          this.scene.updateMatrixWorld(true);
          const bounds = new Box3().setFromObject(gltf.scene);
          if (bounds.isEmpty()) throw new Error("The GLB contains no renderable geometry.");
          this.fitCamera(bounds);
          this.addGround(bounds);

          this.clips = gltf.animations;
          const firstClip = gltf.animations[0];
          if (firstClip) {
            this.mixer = new AnimationMixer(gltf.scene);
            this.action = this.mixer.clipAction(firstClip);
            this.action.play();
            this.playing = true;
            this.onProgress(0, firstClip.duration);
          }

          this.invalidate();
          resolve({
            triangles: countGlbTriangles(gltf.scene),
            clips: gltf.animations.map((clip, index) => ({
              name: clip.name || `Clip ${index + 1}`,
              duration: clip.duration,
            })),
          });
        } catch (error) {
          reject(error);
        }
      }, (error: unknown) => {
        reject(error instanceof Error ? error : new Error("Couldn't parse the GLB model."));
      });
    return promise;
  }

  setWireframe(enabled: boolean): void {
    for (const [material, original] of this.materials) {
      const value = enabled || original;
      if (material.wireframe === value) continue;
      material.wireframe = value;
      material.needsUpdate = true;
    }
    this.invalidate();
  }

  setPlaying(playing: boolean): void {
    if (!this.action) return;
    this.playing = playing;
    this.invalidate();
  }

  selectClip(index: number): void {
    const clip = this.clips[index];
    if (!this.mixer || !clip) return;
    this.mixer.stopAllAction();
    this.action = this.mixer.clipAction(clip);
    this.action.reset().play();
    this.playing = true;
    this.onProgress(0, clip.duration);
    this.invalidate();
  }

  resetView(): void {
    resetGlbOrbitControls(this.controls);
    if (this.model) this.fitCamera(this.homeBounds);
    this.invalidate();
  }

  clearPick(): void {
    if (!this.pickPoint) return;
    this.pickPoint = null;
    this.marker.hidden = true;
    this.onPick(null);
    this.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.frameId !== null) cancelAnimationFrame(this.frameId);
    this.frameId = null;
    this.eventAbort.abort();
    this.resizeObserver.disconnect();
    this.controls.removeEventListener("change", this.invalidate);
    this.controls.removeEventListener("start", this.handleControlStart);
    this.controls.removeEventListener("end", this.handleControlEnd);
    this.controls.dispose();
    this.mixer?.stopAllAction();
    if (this.model && this.mixer) this.mixer.uncacheRoot(this.model);

    this.ktx2?.dispose();

    disposeGlbObject(this.scene);
    this.scene.clear();
    this.environmentTarget.dispose();
    this.renderer.dispose();
    this.marker.hidden = true;
  }

  private fitCamera(bounds: Box3): void {
    this.homeBounds.copy(bounds);
    const center = bounds.getCenter(new Vector3());
    const size = bounds.getSize(new Vector3());
    this.sceneRadius = Math.max(size.length() / 2, 0.00001);
    const verticalFov = MathUtils.degToRad(this.camera.fov);
    const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * this.camera.aspect);
    const distance = this.sceneRadius / Math.sin(Math.min(verticalFov, horizontalFov) / 2) * 1.15;

    this.camera.near = Math.max(this.sceneRadius / 1000, 0.00001);
    this.camera.far = distance + this.sceneRadius * 100;
    this.camera.updateProjectionMatrix();
    this.camera.position.copy(center).add(new Vector3(1, 0.55, 1).normalize().multiplyScalar(distance));
    this.controls.target.copy(center);
    this.controls.minDistance = Math.max(this.sceneRadius * 0.05, this.camera.near * 2);
    this.controls.maxDistance = distance * 20;
    this.controls.update();
    this.controls.saveState();

    this.keyLight.position.copy(center).add(new Vector3(3, 5, 4).normalize().multiplyScalar(distance));
    this.keyLight.target.position.copy(center);
  }

  private addGround(bounds: Box3): void {
    const center = bounds.getCenter(new Vector3());
    const size = bounds.getSize(new Vector3());
    const groundY = bounds.min.y - this.sceneRadius * 0.01;
    const gridCanvas = document.createElement("canvas");
    gridCanvas.width = gridCanvas.height = 512;
    const gridContext = gridCanvas.getContext("2d")!;
    gridContext.strokeStyle = "#7b8290";
    gridContext.lineWidth = 1;
    gridContext.beginPath();
    for (let index = 0; index <= 24; index += 1) {
      const offset = index * (512 / 24) + 0.5;
      gridContext.moveTo(offset, 0);
      gridContext.lineTo(offset, 512);
      gridContext.moveTo(0, offset);
      gridContext.lineTo(512, offset);
    }
    gridContext.stroke();
    gridContext.globalCompositeOperation = "destination-in";
    const gridFade = gridContext.createRadialGradient(256, 256, 40, 256, 256, 256);
    gridFade.addColorStop(0, "rgba(255,255,255,1)");
    gridFade.addColorStop(0.6, "rgba(255,255,255,0.7)");
    gridFade.addColorStop(1, "rgba(255,255,255,0)");
    gridContext.fillStyle = gridFade;
    gridContext.fillRect(0, 0, 512, 512);
    const gridTexture = new CanvasTexture(gridCanvas);
    const grid = new Mesh(
      new PlaneGeometry(this.sceneRadius * 12, this.sceneRadius * 12),
      new MeshBasicMaterial({
        map: gridTexture,
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
      }),
    );
    grid.rotation.x = -Math.PI / 2;
    grid.position.set(center.x, groundY, center.z);
    this.scene.add(grid);

    const shadowCanvas = document.createElement("canvas");
    shadowCanvas.width = shadowCanvas.height = 256;
    const shadowContext = shadowCanvas.getContext("2d")!;
    const shadowGradient = shadowContext.createRadialGradient(128, 128, 0, 128, 128, 128);
    shadowGradient.addColorStop(0, "rgba(0,0,0,0.42)");
    shadowGradient.addColorStop(0.45, "rgba(0,0,0,0.2)");
    shadowGradient.addColorStop(1, "rgba(0,0,0,0)");
    shadowContext.fillStyle = shadowGradient;
    shadowContext.fillRect(0, 0, 256, 256);
    const shadowTexture = new CanvasTexture(shadowCanvas);
    const shadowSize = Math.max(size.x, size.z, this.sceneRadius * 0.6) * 1.8;
    const shadow = new Mesh(
      new PlaneGeometry(shadowSize, shadowSize),
      new MeshBasicMaterial({
        map: shadowTexture,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.set(center.x, groundY + this.sceneRadius * 0.001, center.z);
    this.scene.add(shadow);
  }

  private resize = (): void => {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  };

  private invalidate = (): void => {
    this.dirty = true;
    if (this.frameId !== null || this.disposed) return;
    this.frameId = requestAnimationFrame(this.renderFrame);
  };

  private renderFrame = (time: number): void => {
    this.frameId = null;
    if (this.disposed) return;
    this.dirty = false;
    const delta = this.lastFrame ? Math.min((time - this.lastFrame) / 1000, 0.05) : 0;
    this.lastFrame = time;

    const controlsChanged = this.controls.update();
    if (this.playing) this.mixer?.update(delta);
    if (this.pickPoint) this.updateMarker(time);
    this.renderer.render(this.scene, this.camera);

    if (this.action && time - this.lastProgress >= 100) {
      this.onProgress(this.action.time, this.action.getClip().duration);
      this.lastProgress = time;
    }
    if (this.dirty || controlsChanged || this.playing || this.interacting) {
      if (this.frameId === null) this.frameId = requestAnimationFrame(this.renderFrame);
    }
  };

  private handleControlStart = (): void => {
    this.interacting = true;
    this.onInteract();
    this.invalidate();
  };

  private handleControlEnd = (): void => {
    this.interacting = false;
    this.invalidate();
  };

  private handlePointerDown = (event: PointerEvent): void => {
    this.canvas.focus({ preventScroll: true });
    this.activePointers.add(event.pointerId);
    if (this.activePointers.size > 1) {
      this.gestureBlocked = true;
      this.gestureMoved = true;
      this.pointerStart = null;
      return;
    }
    this.gestureMoved = false;
    if (
      event.button !== 0 || !event.isPrimary || event.shiftKey ||
      event.ctrlKey || event.altKey || event.metaKey
    ) {
      this.gestureBlocked = true;
      this.pointerStart = null;
      return;
    }
    this.pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };

  private handlePointerMove = (event: PointerEvent): void => {
    const start = this.pointerStart;
    if (!start || start.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 4) {
      this.gestureMoved = true;
    }
  };

  private handlePointerUp = (event: PointerEvent): void => {
    const start = this.pointerStart;
    const singlePointer = this.activePointers.size === 1;
    const moved = this.gestureMoved || !!start && Math.hypot(
      event.clientX - start.x,
      event.clientY - start.y,
    ) >= 4;
    this.activePointers.delete(event.pointerId);
    this.pointerStart = null;
    const blocked = this.gestureBlocked;
    if (this.activePointers.size === 0) {
      this.gestureBlocked = false;
      this.gestureMoved = false;
    }
    if (!isGlbSurfaceClick({
      start,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      singlePointer,
      blocked,
      moved,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    })) return;

    const rect = this.canvas.getBoundingClientRect();
    this.pointerNDC.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointerNDC, this.camera);
    this.scene.updateMatrixWorld(true);
    if (this.model) refreshGlbSkinnedBounds(this.model);
    const hit = this.model
      ? this.raycaster.intersectObject(this.model, true).find((entry) => (entry.object as Mesh).isMesh)
      : undefined;
    if (!hit) {
      this.clearPick();
      return;
    }
    this.pickPoint = hit.point.clone();
    this.lastOcclusionCheck = 0;
    this.onPick([hit.point.x, hit.point.y, hit.point.z]);
    this.updateMarker(performance.now());
    this.invalidate();
  };

  private handlePointerCancel = (event: PointerEvent): void => {
    this.activePointers.delete(event.pointerId);
    this.pointerStart = null;
    if (this.activePointers.size === 0) {
      this.gestureBlocked = false;
      this.gestureMoved = false;
    }
  };

  private updateMarker(time: number): void {
    if (!this.pickPoint) return;
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    this.projectedPoint.copy(this.pickPoint).project(this.camera);
    if (this.projectedPoint.z < -1 || this.projectedPoint.z > 1) {
      this.marker.hidden = true;
      return;
    }
    this.marker.hidden = false;
    this.marker.style.transform = `translate(${(
      (this.projectedPoint.x * 0.5 + 0.5) * width
    ).toFixed(1)}px, ${((-this.projectedPoint.y * 0.5 + 0.5) * height).toFixed(1)}px)`;

    if (time - this.lastOcclusionCheck < 100 || !this.model) return;
    this.lastOcclusionCheck = time;
    this.scene.updateMatrixWorld(true);
    refreshGlbSkinnedBounds(this.model);
    this.occlusionVector.copy(this.pickPoint).sub(this.camera.position);
    const distance = this.occlusionVector.length();
    if (distance === 0) return;
    this.raycaster.set(this.camera.position, this.occlusionVector.normalize());
    this.raycaster.far = Math.max(0, distance - Math.max(this.sceneRadius * 0.002, 0.00001));
    const occluded = this.raycaster.intersectObject(this.model, true).length > 0;
    this.raycaster.far = Infinity;
    this.marker.dataset.occluded = String(occluded);
  }
}
