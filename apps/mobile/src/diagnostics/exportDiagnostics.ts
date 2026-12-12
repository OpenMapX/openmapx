import { SHELL_ACTIONS, type ShellState } from "../shell/ShellState";
import type { DiagnosticRow } from "../storage/SessionRepository";
import { validateDiagnostic } from "./DiagnosticRepository";

interface ExportEnvironment {
  appVersion: string | null;
  platform: string;
  screen: ShellState["kind"];
}

/**
 * Version 2 is a small summary suitable for review and text sharing on both
 * platforms. Count events rather than copying stored numbers, time, order or
 * identifiers. No stored object (including legacy dropped-field metadata)
 * enters the report.
 */
export function buildDiagnosticExport(
  rows: readonly DiagnosticRow[],
  { appVersion, platform, screen }: ExportEnvironment,
) {
  const locationBatches = { received: 0, withRejectedFixes: 0, failed: 0 };
  const audio = { spoken: 0, skipped: 0, failed: 0 };
  const errorsByScope: Record<string, number> = {};
  let offlineTransitions = 0;

  for (const { type, fields } of rows) {
    const kept = validateDiagnostic(type, fields)?.kept;
    if (!kept) continue;
    switch (type) {
      case "location.batch":
        // Older failures stored an arbitrary error code rather than a flag.
        // Leave ambiguous rows out of both counters.
        if (Object.hasOwn(fields, "errorCode")) break;
        if (typeof kept.accepted !== "number" || typeof kept.rejected !== "number") break;
        locationBatches.received++;
        if (kept.rejected > 0) locationBatches.withRejectedFixes++;
        if (kept.failed === true) locationBatches.failed++;
        break;
      case "network.transition":
        if (kept.confirmed === true && kept.to === "offline") offlineTransitions++;
        break;
      case "audio.result":
        if (kept.result === "spoken" || kept.result === "skipped" || kept.result === "failed")
          audio[kept.result]++;
        break;
      case "typed.error":
        if (typeof kept.scope === "string")
          errorsByScope[kept.scope] = (errorsByScope[kept.scope] ?? 0) + 1;
        break;
    }
  }

  return {
    schemaVersion: 2,
    appVersion:
      typeof appVersion === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(appVersion)
        ? appVersion
        : "unknown",
    platform: platform === "ios" || platform === "android" ? platform : "unknown",
    screen:
      typeof screen === "string" &&
      Object.hasOwn(SHELL_ACTIONS, screen) &&
      SHELL_ACTIONS[screen].includes("review-diagnostics")
        ? screen
        : "unknown",
    locationBatches,
    audio,
    offlineTransitions,
    // JSON retains insertion order. Sort keys to avoid revealing which error came first.
    errorsByScope: Object.fromEntries(Object.entries(errorsByScope).sort()),
  };
}
