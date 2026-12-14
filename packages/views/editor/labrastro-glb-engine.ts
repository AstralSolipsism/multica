import {
  ACESFilmicToneMapping,
  AnimationMixer,
  Box3,
  DirectionalLight,
  Float32BufferAttribute,
  GridHelper,
  LoadingManager,
  MathUtils,
  Mesh,
  PerspectiveCamera,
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
  type LineBasicMaterial,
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

export interface GlbClipInfo {
  name: string;
  duration: number;
}

export interface GlbModelInfo {
  triangles: number;
  clips: GlbClipInfo[];
}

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

interface GlbEngineOptions {
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  marker: HTMLElement;
  onPick: (point: GlbPoint | null) => void;
  onProgress: (fraction: number) => void;
  onInteract: () => void;
}

type WireframeMaterial = Material & { wireframe?: boolean };

function isGlbSurfaceClick(state: GlbPointerUpState): boolean {
  return !!state.start && state.start.id === state.pointerId && state.singlePointer &&
    !state.blocked && !state.moved && !state.shiftKey && !state.ctrlKey && !state.altKey && !state.metaKey &&
    Math.hypot(state.clientX - state.start.x, state.clientY - state.start.y) < 4;
}

function createModelLoadingManager(onExternal: (error: Error) => void): LoadingManager {
  const manager = new LoadingManager();
  manager.resolveURL = (url) => {
    if (/^(data|blob):/i.test(url)) return url;
    const error = new Error("External GLB resources are not supported in attachment preview.");
    onExternal(error);
    throw error;
  };
  return manager;
}

function createTranscoderLoadingManager(): LoadingManager {
  const manager = new LoadingManager();
  manager.resolveURL = (url) => {
    if (!/(?:^|\/)basis_transcoder[.-]/.test(url)) return url;
    const asset = new URL(url, window.location.href);
    if (asset.protocol === "file:" && window.location.protocol === "file:") {
      return asset.href;
    }
    if (/^https?:$/.test(asset.protocol) && /^https?:$/.test(window.location.protocol)) {
      return `${window.location.origin}${asset.pathname}${asset.search}`;
    }
    return url;
  };
  return manager;
}

class GlbKTX2Loader extends KTX2Loader {
  failure: Error | null = null;
  private disposed = false;

  constructor(
    manager: LoadingManager,
    private readonly onExternal: (error: Error) => void,
  ) {
    super(manager);
  }

  override load(
    _url: string,
    _onLoad: (texture: CompressedTexture) => void,
    _onProgress?: (event: ProgressEvent) => void,
    onError?: (error: unknown) => void,
  ): void {
    const error = new Error("External GLB resources are not supported in attachment preview.");
    this.onExternal(error);
    onError?.(error);
  }

  override init(): Promise<void> {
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
      void pending.catch(() => {}).finally(() => super.dispose());
    }
  }

  override parse(
    buffer: ArrayBuffer,
    onLoad?: (texture: CompressedTexture) => void,
    onError?: (error: unknown) => void,
  ): void {
    super.parse(buffer, onLoad, (error) => {
      const failure = error instanceof Error ? error : new Error("Couldn't decode the KTX2 texture.");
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

function refreshSkinnedBounds(root: Object3D): void {
  root.traverse((object) => {
    const mesh = object as SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
  });
}

function resetOrbitControls(controls: OrbitControls): void {
  const damping = controls.enableDamping;
  // A non-damped update consumes Three's private residual orbit/pan deltas.
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = damping;
  controls.reset();
}

function prepareGeometryForWireframe(geometry: BufferGeometry): void {
  const position = geometry.getAttribute("position") as InterleavedBufferAttribute;
  if (geometry.index !== null || !position.isInterleavedBufferAttribute) return;
  // Three r187 reads position.array.length for wireframe indices, which is the
  // whole interleaved vertex buffer rather than this attribute's packed range.
  const packed = new Float32BufferAttribute(position.count * 3, 3);
  for (let index = 0; index < position.count; index += 1) {
    packed.setXYZ(index, position.getX(index), position.getY(index), position.getZ(index));
  }
  geometry.setAttribute("position", packed);
}

function countTriangles(root: Object3D): number {
  let triangles = 0;
  root.traverse((object) => {
    if (!(object as Mesh).isMesh) return;
    const geometry = (object as Mesh).geometry;
    const count = geometry.index?.count ?? geometry.getAttribute("position")?.count ?? 0;
    triangles += count / 3;
  });
  return Math.floor(triangles);
}

function disposeObject(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    if (!mesh.material) return;
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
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
  private sceneRadius = 1;
  private dirty = true;
  private interacting = false;
  private playing = false;
  private disposed = false;
  private pickPoint: Vector3 | null = null;
  private pointerStart: { id: number; x: number; y: number } | null = null;
  private gestureBlocked = false;
  private gestureMoved = false;

  constructor(private readonly options: GlbEngineOptions) {
    this.renderer = new WebGLRenderer({
      canvas: options.canvas,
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
    this.controls = new OrbitControls(this.camera, options.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener("change", this.invalidate);
    this.controls.addEventListener("start", this.handleControlStart);
    this.controls.addEventListener("end", this.handleControlEnd);
    const listenerOptions = { signal: this.eventAbort.signal };
    options.canvas.addEventListener("pointerdown", this.handlePointerDown, listenerOptions);
    options.canvas.addEventListener("pointermove", this.handlePointerMove, listenerOptions);
    options.canvas.addEventListener("pointerup", this.handlePointerUp, listenerOptions);
    options.canvas.addEventListener("pointercancel", this.handlePointerCancel, listenerOptions);
    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(options.container);
    this.resize();
  }

  async load(buffer: ArrayBuffer): Promise<GlbModelInfo> {
    if (this.disposed) {
      throw new DOMException("The GLB preview was cancelled.", "AbortError");
    }
    let externalError: Error | null = null;
    const onExternal = (error: Error) => {
      externalError = error;
    };
    const modelManager = createModelLoadingManager(onExternal);
    const transcoderManager = createTranscoderLoadingManager();
    const ktx2 = new GlbKTX2Loader(transcoderManager, onExternal)
      .setWorkerLimit(1)
      .detectSupport(this.renderer);
    this.ktx2 = ktx2;
    const loader = new GLTFLoader(modelManager).setKTX2Loader(ktx2);
    const { promise, resolve, reject } = Promise.withResolvers<GlbModelInfo>();
    loader.parse(buffer, "", (gltf) => {
      if (this.disposed) {
        disposeObject(gltf.scene);
        reject(new DOMException("The GLB preview was cancelled.", "AbortError"));
        return;
      }
      try {
        if (externalError) throw externalError;
        if (ktx2.failure) throw ktx2.failure;
        this.model = gltf.scene;
        this.scene.add(gltf.scene);
        gltf.scene.traverse((object) => {
          const mesh = object as Mesh;
          if (!mesh.isMesh) return;
          prepareGeometryForWireframe(mesh.geometry);
          for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            const wireframe = material as WireframeMaterial;
            if ("wireframe" in wireframe && !this.materials.has(wireframe)) {
              this.materials.set(wireframe, wireframe.wireframe ?? false);
            }
          }
        });
        this.scene.updateMatrixWorld(true);
        const bounds = new Box3().setFromObject(gltf.scene);
        if (bounds.isEmpty()) throw new Error("The GLB contains no renderable geometry.");
        this.fitCamera(bounds);
        this.addGrid(bounds);
        this.clips = gltf.animations;
        const firstClip = gltf.animations[0];
        if (firstClip) {
          this.mixer = new AnimationMixer(gltf.scene);
          this.action = this.mixer.clipAction(firstClip);
          this.action.play();
          this.playing = true;
        }
        this.invalidate();
        resolve({
          triangles: countTriangles(gltf.scene),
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
    if (this.action) {
      this.playing = playing;
      this.invalidate();
    }
  }

  selectClip(index: number): void {
    const clip = this.clips[index];
    if (!this.mixer || !clip) return;
    this.mixer.stopAllAction();
    this.action = this.mixer.clipAction(clip);
    this.action.reset().play();
    this.playing = true;
    this.options.onProgress(0);
    this.invalidate();
  }

  resetView(): void {
    resetOrbitControls(this.controls);
    if (this.model) this.fitCamera(this.homeBounds);
    this.invalidate();
  }

  clearPick(): void {
    if (!this.pickPoint) return;
    this.pickPoint = null;
    this.options.marker.hidden = true;
    this.options.onPick(null);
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
    disposeObject(this.scene);
    this.scene.clear();
    this.environmentTarget.dispose();
    this.renderer.dispose();
    this.options.marker.hidden = true;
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

  private addGrid(bounds: Box3): void {
    const center = bounds.getCenter(new Vector3());
    const grid = new GridHelper(this.sceneRadius * 12, 24, 0x7b8290, 0x7b8290);
    grid.position.set(center.x, bounds.min.y, center.z);
    const material = grid.material as LineBasicMaterial;
    material.transparent = true;
    material.opacity = 0.18;
    material.depthWrite = false;
    this.scene.add(grid);
  }

  private resize = (): void => {
    const width = this.options.container.clientWidth;
    const height = this.options.container.clientHeight;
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
    this.renderer.render(this.scene, this.camera);
    if (this.pickPoint) this.updateMarker();
    if (this.playing && this.action) {
      const duration = this.action.getClip().duration;
      this.options.onProgress(duration > 0 ? Math.min(this.action.time / duration, 1) : 0);
    }
    if (this.dirty || controlsChanged || this.playing || this.interacting) {
      if (this.frameId === null) this.frameId = requestAnimationFrame(this.renderFrame);
    }
  };

  private handleControlStart = (): void => {
    this.interacting = true;
    this.options.onInteract();
    this.invalidate();
  };

  private handleControlEnd = (): void => {
    this.interacting = false;
    this.invalidate();
  };

  private handlePointerDown = (event: PointerEvent): void => {
    this.options.canvas.focus({ preventScroll: true });
    this.activePointers.add(event.pointerId);
    if (this.activePointers.size > 1) {
      this.gestureBlocked = true;
      this.gestureMoved = true;
      this.pointerStart = null;
      return;
    }
    this.gestureMoved = false;
    if (event.button !== 0 || !event.isPrimary || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) {
      this.gestureBlocked = true;
      this.pointerStart = null;
      return;
    }
    this.pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };

  private handlePointerMove = (event: PointerEvent): void => {
    const start = this.pointerStart;
    if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 4) {
      this.gestureMoved = true;
    }
  };

  private handlePointerUp = (event: PointerEvent): void => {
    const start = this.pointerStart;
    const singlePointer = this.activePointers.size === 1;
    const moved = this.gestureMoved || !!start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 4;
    this.activePointers.delete(event.pointerId);
    this.pointerStart = null;
    const blocked = this.gestureBlocked;
    if (this.activePointers.size === 0) {
      this.gestureBlocked = false;
      this.gestureMoved = false;
    }
    if (!isGlbSurfaceClick({
      start,
      blocked,
      moved,
      singlePointer,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
    })) return;
    const rect = this.options.canvas.getBoundingClientRect();
    this.pointerNDC.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointerNDC, this.camera);
    this.scene.updateMatrixWorld(true);
    if (this.model) refreshSkinnedBounds(this.model);
    const hit = this.model
      ? this.raycaster.intersectObject(this.model, true).find((entry) => (entry.object as Mesh).isMesh)
      : undefined;
    if (!hit) {
      this.clearPick();
      return;
    }
    this.pickPoint = hit.point.clone();
    this.options.onPick([hit.point.x, hit.point.y, hit.point.z]);
    this.updateMarker();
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

  private updateMarker(): void {
    if (!this.pickPoint) return;
    const width = this.options.container.clientWidth;
    const height = this.options.container.clientHeight;
    this.projectedPoint.copy(this.pickPoint).project(this.camera);
    if (this.projectedPoint.z < -1 || this.projectedPoint.z > 1) {
      this.options.marker.hidden = true;
      return;
    }
    this.options.marker.hidden = false;
    this.options.marker.style.transform = `translate(${(
      (this.projectedPoint.x * 0.5 + 0.5) * width
    ).toFixed(1)}px, ${((-this.projectedPoint.y * 0.5 + 0.5) * height).toFixed(1)}px)`;
  }
}
