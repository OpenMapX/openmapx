/**
 * Compressed-sparse-row (CSR) 2D uniform spatial grid.
 *
 * Items are inserted in index order (`0..count-1`), so every cell bucket
 * naturally preserves original index order for exact tie-breaking.
 */

export interface UniformGrid {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cols: number;
  invSpanX: number;
  invSpanY: number;
  offsets: Int32Array;
  indices: Int32Array;
}

function clampCell(value: number, cols: number): number {
  if (value < 0) return 0;
  return value >= cols ? cols - 1 : value;
}

/**
 * Build a `cols × cols` CSR grid over `[minX, maxX] × [minY, maxY]`.
 * `boxes` holds `[bMinX, bMinY, bMaxX, bMaxY]` per item (stride 4).
 * Items with `bMinX > bMaxX` or `bMinY > bMaxY` are skipped.
 */
export function buildUniformGrid(
  boxes: Float64Array,
  count: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  cols = 16,
): UniformGrid {
  const cells = cols * cols;
  const invSpanX = cols / Math.max(1e-6, maxX - minX);
  const invSpanY = cols / Math.max(1e-6, maxY - minY);
  const counts = new Int32Array(cells);
  let totalRefs = 0;

  for (let i = 0; i < count; i++) {
    const base = i * 4;
    const bMinX = boxes[base] as number;
    const bMinY = boxes[base + 1] as number;
    const bMaxX = boxes[base + 2] as number;
    const bMaxY = boxes[base + 3] as number;
    if (bMinX > bMaxX || bMinY > bMaxY) continue;
    const gx0 = clampCell(Math.floor((bMinX - minX) * invSpanX), cols);
    const gx1 = clampCell(Math.floor((bMaxX - minX) * invSpanX), cols);
    const gy0 = clampCell(Math.floor((bMinY - minY) * invSpanY), cols);
    const gy1 = clampCell(Math.floor((bMaxY - minY) * invSpanY), cols);
    for (let gy = gy0; gy <= gy1; gy++) {
      const row = gy * cols;
      for (let gx = gx0; gx <= gx1; gx++) {
        counts[row + gx] = (counts[row + gx] as number) + 1;
        totalRefs++;
      }
    }
  }

  const offsets = new Int32Array(cells + 1);
  for (let c = 0; c < cells; c++) {
    offsets[c + 1] = (offsets[c] as number) + (counts[c] as number);
  }
  const indices = new Int32Array(totalRefs);
  const writePos = new Int32Array(offsets.subarray(0, cells));

  for (let i = 0; i < count; i++) {
    const base = i * 4;
    const bMinX = boxes[base] as number;
    const bMinY = boxes[base + 1] as number;
    const bMaxX = boxes[base + 2] as number;
    const bMaxY = boxes[base + 3] as number;
    if (bMinX > bMaxX || bMinY > bMaxY) continue;
    const gx0 = clampCell(Math.floor((bMinX - minX) * invSpanX), cols);
    const gx1 = clampCell(Math.floor((bMaxX - minX) * invSpanX), cols);
    const gy0 = clampCell(Math.floor((bMinY - minY) * invSpanY), cols);
    const gy1 = clampCell(Math.floor((bMaxY - minY) * invSpanY), cols);
    for (let gy = gy0; gy <= gy1; gy++) {
      const row = gy * cols;
      for (let gx = gx0; gx <= gx1; gx++) {
        const cell = row + gx;
        const pos = writePos[cell] as number;
        indices[pos] = i;
        writePos[cell] = pos + 1;
      }
    }
  }

  return { minX, minY, maxX, maxY, cols, invSpanX, invSpanY, offsets, indices };
}

export function gridCellIndex(grid: UniformGrid, x: number, y: number): number {
  const gx = clampCell(Math.floor((x - grid.minX) * grid.invSpanX), grid.cols);
  const gy = clampCell(Math.floor((y - grid.minY) * grid.invSpanY), grid.cols);
  return gy * grid.cols + gx;
}
