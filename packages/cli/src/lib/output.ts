import { DataManagerHttpError } from "@openmapx/core/data-manager-sdk";
import kleur from "kleur";
import { refusedRequest } from "./data-manager-failure";

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export const log = {
  info: (msg: string) => console.log(msg),
  ok: (msg: string) => console.log(kleur.green(`✓ ${msg}`)),
  warn: (msg: string) => console.error(kleur.yellow(`⚠ ${msg}`)),
  err: (msg: string) => console.error(kleur.red(`✗ ${msg}`)),
  dim: (msg: string) => console.log(kleur.dim(msg)),
};

/** The message of an error, then those of its causes that it does not repeat. */
export function failureMessage(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined; depth += 1) {
    const message =
      current instanceof DataManagerHttpError
        ? refusedRequest(current)
        : current instanceof Error
          ? current.message || current.name
          : String(current);
    if (!messages.some((earlier) => earlier.includes(message))) messages.push(message);
    current = current instanceof Error ? (current.cause ?? undefined) : undefined;
  }
  return messages.join("\nCaused by: ");
}

/** Keep stdout clean for a command that streams binary data there. */
export function routeLogsToStderr(): void {
  log.info = (msg) => console.error(msg);
  log.ok = (msg) => console.error(kleur.green(`✓ ${msg}`));
  log.dim = (msg) => console.error(kleur.dim(msg));
}

export interface TableColumn {
  key: string;
  header: string;
  width?: number;
}

export function table(columns: TableColumn[], rows: Array<Record<string, string>>): string {
  const widths = columns.map(
    (c) => c.width ?? Math.max(c.header.length, ...rows.map((r) => (r[c.key] ?? "").length)),
  );
  const hdr = columns.map((c, i) => c.header.padEnd(widths[i] ?? 0)).join("  ");
  const sep = widths.map((w) => "─".repeat(w)).join("  ");
  const body = rows
    .map((r) => columns.map((c, i) => (r[c.key] ?? "").padEnd(widths[i] ?? 0)).join("  "))
    .join("\n");
  return `${kleur.bold(hdr)}\n${kleur.dim(sep)}\n${body}`;
}
