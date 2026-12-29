/** Optimization may only permute intermediate stops. Equal coordinates can be distinct visits. */
export function isValidWaypointOrder(order: unknown, count: number): order is number[] {
  if (!Array.isArray(order) || order.length !== count) return false;
  if (order[0] !== 0 || order.at(-1) !== count - 1) return false;
  const seen = new Set<number>();
  for (const index of order) {
    if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) return false;
    seen.add(index);
  }
  return true;
}
