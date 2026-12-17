export function guaranteed<T>(value: T | null | undefined, what: string): T {
  if (value === undefined || value === null) throw Error(`Configuration ${what} unavailable`);
  return value;
}
export function freeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}
