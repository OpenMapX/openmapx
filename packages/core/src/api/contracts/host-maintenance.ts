import type { AdminJobType } from "../../jobs/vocabulary";

/** Advisory UI/CLI exclusion list; server writer admission remains authoritative. */
export const HOST_MUTATING_JOB_TYPES = [
  "system.update",
  "system.converge",
  "system.revert",
  "platform.apply",
  "system.diagnostics.collect",
  "service.start",
  "service.stop",
  "service.restart",
  "service.apply",
  "service.batch.run",
  "data.operation.run",
  "backup.operation.run",
  "extension.install",
  "extension.remove",
  "extension.enable",
  "extension.disable",
  "extension.purge",
] as const satisfies readonly AdminJobType[];
