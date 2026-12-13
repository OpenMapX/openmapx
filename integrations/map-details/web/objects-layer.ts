import {
  bilinear,
  cameraMatrix,
  instanceMatrix,
  type MercatorOrigin,
  mercatorOrigin,
  signalCoordKey,
} from "@openmapx/core";
import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map as MaplibreMap,
} from "maplibre-gl";
import {
  AmbientLight,
  type BufferGeometry,
  Camera,
  Color,
  DirectionalLight,
  InstancedMesh,
  Matrix4,
  type MeshBasicMaterial,
  MeshLambertMaterial,
  Scene,
  Vector3,
  Vector4,
  WebGLRenderer,
} from "three";
import { INSTANCE_STRIDE, type ModelKind } from "./derive/forest";
import { EARTH_CIRCUMFERENCE_M, tileCentreLat } from "./derive/units";
import { ForestVisibility } from "./forest-visibility";
import {
  applyPalette,
  buildModel,
  contactShadowGeometry,
  contactShadowMaterial,
  type Palette,
  SIGNAL_HEAD_CENTRE,
} from "./models";
import { FURNITURE_MIN_ZOOM, type Selection } from "./selection";

export const OBJECTS_LAYER_ID = "openmapx-map-details-objects";

/** The three.js side of the shared scene light; `night` selects the night palette. */
export interface ObjectLighting {
  /** Towards the light, in scene space (x east, y north, z up). */
  direction: [number, number, number];
  color: string;
  intensity: number;
  ambientColor: string;
  ambientIntensity: number;
  night: boolean;
}

/** Below this the globe has fully blended to the flat map at street zoom. */
const GLOBE_TRANSITION_LIMIT = 0.01;
/** At night the objects read as dim silhouettes rather than black. */
const NIGHT_AMBIENT_FLOOR = 0.35;
const TERRAIN_GRID = 9;
const SHADOW_PER_CROWN = 1.3;
const TREE_KINDS = new Set<ModelKind>(["broadleaf", "conifer"]);

type Terrain = Float32Array | "pending" | null;

interface SignalNode {
  key: string;
  heads: { cell: string; position: Vector4 }[];
  visible: boolean;
}

/**
 * Draws forests and street objects as instanced procedural models inside
 * MapLibre's 3D pass, sharing its depth buffer. One instanced mesh per model
 * and level of detail. Instance matrices are written relative to the origin
 * given with the instances. Visibility changes compact the same batches.
 */
export class MapDetailsObjectsLayer implements CustomLayerInterface {
  readonly id = OBJECTS_LAYER_ID;
  readonly type = "custom" as const;
  readonly renderingMode = "3d" as const;
  private map: MaplibreMap | undefined;
  private renderer: WebGLRenderer | undefined;
  private unsupportedReported = false;
  private readonly scene = new Scene();
  private readonly camera = new Camera();
  private readonly sun = new DirectionalLight();
  private readonly ambient = new AmbientLight();
  private readonly material = new MeshLambertMaterial({ vertexColors: true });
  private readonly shadowMaterial: MeshBasicMaterial = contactShadowMaterial();
  private readonly geometries = new Map<string, BufferGeometry>();
  private readonly meshes = new Map<string, InstancedMesh>();
  private shadows: InstancedMesh;
  private readonly forest = new ForestVisibility();
  private origin: MercatorOrigin | null = null;
  private palette: Palette = "day";
  private mappedDrawn = false;
  private reportSignals?: (keys: ReadonlySet<string>) => void;
  private readonly signals = new Map<string, SignalNode>();
  private readonly signalMatrix = new Matrix4();
  private readonly clip = new Vector4();
  private reportedSignals: ReadonlySet<string> | undefined;

  constructor(private readonly options: { lighting: ObjectLighting; onUnsupported(): void }) {
    this.scene.add(this.ambient, this.sun);
    this.shadows = this.createShadows(0);
    this.applyLighting(options.lighting);
  }

  /** The instanced meshes by "kind|lod" (for tests and diagnostics). */
  instancedMeshes(): ReadonlyMap<string, InstancedMesh> {
    return this.meshes;
  }

  shadowMesh(): InstancedMesh {
    return this.shadows;
  }

  ambientIntensity(): number {
    return this.ambient.intensity;
  }

  /** Whether the current instances include an OpenStreetMap object (not only planted trees). */
  drewMapped(): boolean {
    return this.mappedDrawn;
  }

  setSignalReporter(report?: (keys: ReadonlySet<string>) => void): void {
    this.reportSignals = report;
    this.reportedSignals = undefined;
  }

  private clearSignalReport(): void {
    if (this.reportedSignals?.size) this.reportSignals?.(new Set());
    this.reportedSignals = undefined;
  }

  /** Restore the flat fallback while affected cells wait for their next terrain batch. */
  invalidateSignalGround(retained?: ReadonlyMap<string, Terrain>): void {
    if (!retained?.size) {
      this.signals.clear();
      this.clearSignalReport();
      return;
    }
    for (const signal of this.signals.values()) {
      for (let i = signal.heads.length - 1; i >= 0; i--) {
        const head = signal.heads[i];
        if (head && !retained.has(head.cell)) signal.heads.splice(i, 1);
      }
    }
    if (this.reportedSignals?.size) this.reportVisibleSignals("withdraw");
  }

  /** A node may still be on screen after its only kerbside pole leaves the view. */
  private reportVisibleSignals(mode: "draw" | "withdraw"): void {
    if (!this.reportSignals) return;
    let count = 0;
    let changed = false;
    for (const signal of this.signals.values()) {
      signal.visible = false;
      if (mode === "withdraw" && !this.reportedSignals?.has(signal.key)) continue;
      for (const head of signal.heads) {
        const { x, y, z, w } = this.clip
          .copy(head.position)
          .applyMatrix4(this.camera.projectionMatrix);
        if (Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) < w) {
          signal.visible = true;
          count++;
          if (!this.reportedSignals?.has(signal.key)) changed = true;
          break;
        }
      }
    }
    if (!changed && count === (this.reportedSignals?.size ?? 0)) return;
    const visible = new Set<string>();
    for (const signal of this.signals.values()) if (signal.visible) visible.add(signal.key);
    this.reportedSignals = visible;
    this.reportSignals(visible);
  }

  /** New instances around `origin` ([lng, lat]); repaints. */
  setInstances(
    selection: Selection,
    origin: [number, number],
    terrain?: ReadonlyMap<string, Terrain>,
    satellite = false,
  ): void {
    this.origin = mercatorOrigin(origin[0], origin[1]);
    this.layout(selection, this.origin, terrain, satellite);
    this.map?.triggerRepaint();
  }

  setLighting(lighting: ObjectLighting): void {
    if (this.applyLighting(lighting)) this.map?.triggerRepaint();
  }

  private applyLighting(lighting: ObjectLighting): boolean {
    const position = new Vector3(...lighting.direction).normalize();
    const sunColor = new Color(lighting.color);
    const skyColor = new Color(lighting.ambientColor);
    const ambient = lighting.night
      ? Math.max(lighting.ambientIntensity, NIGHT_AMBIENT_FLOOR)
      : lighting.ambientIntensity;
    const palette: Palette = lighting.night ? "night" : "day";
    const changed =
      !this.sun.position.equals(position) ||
      !this.sun.color.equals(sunColor) ||
      this.sun.intensity !== lighting.intensity ||
      !this.ambient.color.equals(skyColor) ||
      this.ambient.intensity !== ambient ||
      palette !== this.palette;
    if (!changed) return false;
    this.sun.position.copy(position);
    this.sun.color.copy(sunColor);
    this.sun.intensity = lighting.intensity;
    this.ambient.color.copy(skyColor);
    this.ambient.intensity = ambient;
    if (palette !== this.palette) {
      this.palette = palette;
      for (const geometry of this.geometries.values()) applyPalette(geometry, palette);
    }
    return true;
  }

  private geometry(kind: ModelKind, lod: "near" | "far"): BufferGeometry {
    const key = `${kind}|${lod}`;
    let geometry = this.geometries.get(key);
    if (!geometry) {
      geometry = buildModel(kind, lod);
      applyPalette(geometry, this.palette);
      this.geometries.set(key, geometry);
    }
    return geometry;
  }

  private meshFor(kind: ModelKind, lod: "near" | "far", needed: number): InstancedMesh {
    const key = `${kind}|${lod}`;
    const existing = this.meshes.get(key);
    if (existing && existing.instanceMatrix.count >= needed) return existing;
    const capacity = Math.max(needed, (existing?.instanceMatrix.count ?? 0) * 2, 16);
    const mesh = new InstancedMesh(this.geometry(kind, lod), this.material, capacity);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 1;
    if (existing) {
      this.scene.remove(existing);
      existing.dispose();
    }
    this.scene.add(mesh);
    this.meshes.set(key, mesh);
    return mesh;
  }

  private createShadows(capacity: number): InstancedMesh {
    const mesh = new InstancedMesh(
      contactShadowGeometry(),
      this.shadowMaterial,
      Math.max(capacity, 16),
    );
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    // Discs darken the ground before the trees stand on it.
    mesh.renderOrder = 0;
    mesh.count = 0;
    this.scene.add(mesh);
    return mesh;
  }

  /** Write every visible instance's matrix relative to the origin. */
  private layout(
    selection: Selection,
    origin: MercatorOrigin,
    terrain: ReadonlyMap<string, Terrain> | undefined,
    satellite: boolean,
  ): void {
    for (const mesh of this.meshes.values()) mesh.count = 0;
    this.shadows.count = 0;
    this.mappedDrawn = false;
    this.signals.clear();
    const matrix = new Float32Array(16);
    const tint = new Color();
    let trees = 0;
    for (const set of [...selection.near, ...selection.far]) {
      if (TREE_KINDS.has(set.kind)) trees += set.count;
    }
    this.forest.reset(trees);
    if (trees > this.shadows.instanceMatrix.count) {
      this.scene.remove(this.shadows);
      this.shadows.geometry.dispose();
      this.shadows.dispose();
      this.shadows = this.createShadows(trees * 2);
    }
    const cells = selection.cells.map((cell) => {
      const lat = tileCentreLat(16, cell.y);
      const size = (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / 2 ** 16;
      const corner = { x: cell.x / 2 ** 16, y: (cell.y + 1) / 2 ** 16 };
      // Ground metres in the cell, scaled to the origin's metres (Mercator scale).
      const k =
        1 / (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / origin.metersToUnits;
      return {
        key: cell.key,
        size,
        corner,
        k,
        east: (corner.x - origin.x) / origin.metersToUnits,
        north: -(corner.y - origin.y) / origin.metersToUnits,
        terrain: terrain?.get(cell.key) ?? null,
      };
    });
    for (const level of ["near", "far"] as const) {
      for (const set of selection[level]) {
        const mesh = this.meshFor(set.kind, level, set.count);
        const tree = TREE_KINDS.has(set.kind);
        let n = 0;
        for (let i = 0; i < set.count; i++) {
          const cell = cells[set.cell[i] as number];
          if (!cell || cell.terrain === "pending") continue;
          const row = i * INSTANCE_STRIDE;
          const x = set.data[row] as number;
          const y = set.data[row + 1] as number;
          const heading = set.data[row + 2] as number;
          const height = set.data[row + 3] as number;
          const crown = set.data[row + 4] as number;
          const jitter = set.data[row + 6] as number;
          const mapped = set.data[row + 7];
          if (satellite && mapped === 0) continue;
          const ground = cell.terrain
            ? bilinear(cell.terrain, TERRAIN_GRID, x / cell.size, y / cell.size)
            : 0;
          const px = cell.east + x * cell.k;
          const py = cell.north + y * cell.k;
          const pz = ground * cell.k;
          instanceMatrix(
            matrix,
            0,
            px,
            py,
            pz,
            heading,
            (tree ? crown : height) * cell.k,
            height * cell.k,
          );
          mesh.instanceMatrix.array.set(matrix, n * 16);
          const shade = 1 + jitter;
          mesh.setColorAt(n, tint.setRGB(shade, shade, shade));
          if (mapped === 1) this.mappedDrawn = true;
          if (set.kind === "signal" && set.signalNodes && this.reportSignals) {
            // Match on the road node. The same node can have two kerbside poles.
            const mx = cell.corner.x + (set.signalNodes[2 * i] as number) / cell.size / 2 ** 16;
            const my = cell.corner.y - (set.signalNodes[2 * i + 1] as number) / cell.size / 2 ** 16;
            if (Number.isFinite(mx) && Number.isFinite(my)) {
              const key = signalCoordKey([
                mx * 360 - 180,
                (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI,
              ]);
              const signal = this.signals.get(key) ?? { key, heads: [], visible: false };
              signal.heads.push({
                cell: cell.key,
                position: new Vector4(...SIGNAL_HEAD_CENTRE, 1).applyMatrix4(
                  this.signalMatrix.fromArray(matrix),
                ),
              });
              this.signals.set(key, signal);
            }
          }
          if (tree) {
            const shadowIndex = this.shadows.count++;
            instanceMatrix(matrix, 0, px, py, pz, 0, crown * SHADOW_PER_CROWN * cell.k, 1);
            this.shadows.instanceMatrix.array.set(matrix, shadowIndex * 16);
            if (mapped === 0) this.forest.add(mesh, n, this.shadows, shadowIndex);
          }
          n++;
        }
        mesh.count = n;
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
    }
    this.forest.finish(this.shadows.count);
    this.shadows.instanceMatrix.needsUpdate = true;
  }

  onAdd(map: MaplibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    if (this.renderer?.getContext() === gl) return;
    this.clearSignalReport();
    this.disposeRenderer();
    try {
      const renderer = new WebGLRenderer({ canvas: map.getCanvas(), context: gl });
      renderer.autoClear = false;
      this.renderer = renderer;
    } catch {
      this.renderer = undefined;
      if (!this.unsupportedReported) {
        this.unsupportedReported = true;
        this.options.onUnsupported();
      }
    }
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const renderer = this.renderer;
    if (!renderer || !this.origin || !this.map) return;
    const projection = args.defaultProjectionData;
    if (projection.projectionTransition >= GLOBE_TRANSITION_LIMIT || gl.isContextLost?.()) {
      this.clearSignalReport();
      return;
    }
    this.camera.projectionMatrix.fromArray(cameraMatrix(projection.mainMatrix, this.origin));
    this.forest.update(this.camera.projectionMatrix);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    renderer.resetState();
    renderer.render(this.scene, this.camera);
    renderer.resetState();
    if (!this.reportSignals) return;
    if (this.map.getZoom() < FURNITURE_MIN_ZOOM) this.clearSignalReport();
    else this.reportVisibleSignals("draw");
  }

  /** Off the map: keep the renderer for this GL context and the instances for a re-add. */
  onRemove(): void {
    this.map = undefined;
    this.clearSignalReport();
  }

  dispose(): void {
    this.onRemove();
    this.reportSignals = undefined;
    this.signals.clear();
    this.forest.reset();
    for (const mesh of this.meshes.values()) mesh.dispose();
    this.meshes.clear();
    for (const geometry of this.geometries.values()) geometry.dispose();
    this.geometries.clear();
    this.shadows.geometry.dispose();
    this.shadows.dispose();
    this.material.dispose();
    this.shadowMaterial.map?.dispose();
    this.shadowMaterial.dispose();
    this.disposeRenderer();
  }

  private disposeRenderer(): void {
    this.renderer?.dispose();
    this.renderer = undefined;
  }
}
