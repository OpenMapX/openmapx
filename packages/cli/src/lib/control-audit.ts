import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { leaseStoreDirectory } from "@openmapx/core/build-artifacts";
import { log } from "./output";

/** The host operator's audit file, in the agent's state beside its lease store. */
export function controlAuditPath(infraDir: string): string {
  return join(leaseStoreDirectory(infraDir), "control-audit.jsonl");
}

/**
 * Appends one entry to the host operator's audit file, synced before it
 * returns, and prints it. Host commands that end, resolve or apply something
 * without the API record it here.
 */
export function appendControlAudit(infraDir: string, entry: Record<string, unknown>): void {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  // Safe mode may be the first control command on an installation.
  mkdirSync(leaseStoreDirectory(infraDir), { recursive: true, mode: 0o700 });
  const fd = openSync(controlAuditPath(infraDir), "a", 0o600);
  try {
    writeSync(fd, `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  log.info(`control audit: ${line}`);
}
