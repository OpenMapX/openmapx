export interface Ctx {
  id: string;
  /** @deprecated since 1.0 (2026-12-01); removable from 1.2 and after 2027-06-01. Use schedule instead. */
  cron?: (expr: string) => void;
  schedule(name: string, options: { everyMs: number }): void;
}
export function make(id: string): Ctx;
export function make(id: string, strict: boolean): Ctx;
export function make(id: string, _strict?: boolean): Ctx {
  return { id, schedule() {} };
}
export const LIMIT = 5;
export type Mode = "a" | "b";
export { helper as renamed } from "./extra";
declare const host: Ctx;
export const { cron } = host;
