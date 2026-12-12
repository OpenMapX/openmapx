import { Box3, Frustum, type InstancedMesh, Matrix4 } from "three";

const GROUP_METRES = 64;
const GUARD_METRES = 16;
const MIN_SAVING = 64;

interface Group {
  bounds: Box3;
  guarded: Box3;
  count: number;
  keep: boolean;
  next: boolean;
}

interface Batch {
  rows: (Group | undefined)[];
  count: number;
  matrices?: Float32Array;
  colors?: Float32Array;
}

/** Preserve the full selection only when the first group actually drops out. */
function compact(mesh: InstancedMesh, batch: Batch): void {
  const matrices = mesh.instanceMatrix.array;
  const colors = mesh.instanceColor?.array;
  if (!batch.count) {
    batch.count = mesh.count;
    batch.matrices ??= new Float32Array(matrices.length);
    batch.matrices.set(matrices);
    if (colors) {
      batch.colors ??= new Float32Array(colors.length);
      batch.colors.set(colors);
    }
  }
  const source = batch.matrices as Float32Array;
  let kept = 0;
  for (let i = 0; i < batch.count; i++) {
    // Mapped trees are always kept. Only planted rows belong to a group.
    if (batch.rows[i]?.keep === false) continue;
    for (let j = 0; j < 16; j++) matrices[16 * kept + j] = source[16 * i + j] as number;
    if (colors && batch.colors) {
      for (let j = 0; j < 3; j++) colors[3 * kept + j] = batch.colors[3 * i + j] as number;
    }
    kept++;
  }
  mesh.count = kept;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/**
 * A group owns a conservative volume, never a draw call. Reuse the renderer’s
 * kind/LOD batches, keeping a recoverable copy for turns and zoom changes.
 */
export class ForestVisibility {
  private readonly frustum = new Frustum();
  private readonly matrix = new Matrix4();
  private readonly box = new Box3();
  private readonly groups = new Map<string, Group>();
  private readonly batches = new Map<InstancedMesh, Batch>();
  private readonly buffers = new WeakMap<InstancedMesh, Batch>();
  private minimum = MIN_SAVING;
  private enabled = false;

  reset(selected = 0): void {
    this.groups.clear();
    this.batches.clear();
    this.enabled = selected >= MIN_SAVING;
  }

  private include(mesh: InstancedMesh, index: number, group: Group): void {
    let batch = this.batches.get(mesh);
    if (!batch) {
      batch = this.buffers.get(mesh) ?? { rows: [], count: 0 };
      this.buffers.set(mesh, batch);
      batch.count = 0;
      batch.rows.length = 0;
      this.batches.set(mesh, batch);
    }
    batch.rows[index] = group;
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    mesh.getMatrixAt(index, this.matrix);
    group.bounds.union(this.box.copy(geometry.boundingBox as Box3).applyMatrix4(this.matrix));
  }

  /** Called once per planted row, after both matrices include the sampled elevation. */
  add(tree: InstancedMesh, index: number, shadows: InstancedMesh, shadowIndex: number): void {
    if (!this.enabled) return;
    const m = tree.instanceMatrix.array;
    const x = Math.floor((m[index * 16 + 12] as number) / GROUP_METRES);
    const y = Math.floor((m[index * 16 + 13] as number) / GROUP_METRES);
    const key = `${x}/${y}`;
    let group = this.groups.get(key);
    if (!group) {
      group = { bounds: new Box3(), guarded: new Box3(), count: 0, keep: true, next: true };
      this.groups.set(key, group);
    }
    group.count++;
    this.include(tree, index, group);
    this.include(shadows, shadowIndex, group);
  }

  finish(treeCount: number): void {
    this.minimum = Math.max(MIN_SAVING, treeCount * 0.1);
    for (const group of this.groups.values()) {
      group.guarded.copy(group.bounds).expandByScalar(GUARD_METRES);
      // A little slack for edge pixels before a previously skipped group returns.
      group.bounds.expandByScalar(1);
    }
  }

  update(projection: Matrix4): void {
    if (!this.groups.size) return;
    this.frustum.setFromProjectionMatrix(projection);
    // Keep an extra band in motion. Repack only when an excluded group
    // approaches the view or a substantial part of the old view has left it.
    let leaving = 0;
    let entering = false;
    let outside = 0;
    for (const g of this.groups.values()) {
      g.next = this.frustum.intersectsBox(g.guarded);
      if (!g.next) {
        outside += g.count;
        if (g.keep) leaving += g.count;
      } else if (!g.keep && this.frustum.intersectsBox(g.bounds)) entering = true;
    }
    if (!entering && leaving < this.minimum) return;
    const compacted = outside >= this.minimum;
    for (const g of this.groups.values()) g.keep = !compacted || g.next;
    for (const [mesh, batch] of this.batches) compact(mesh, batch);
  }
}
