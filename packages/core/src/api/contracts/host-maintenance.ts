import type { AdminJobType } from "../../jobs/vocabulary";

/** Advisory UI/CLI exclusion list; server writer admission remains authoritative. */
export const HOST_MUTATING_JOB_TYPES = [
  "platform.apply",
  "service.apply",
  "data.operation.run",
  "extension.install",
  "extension.remove",
  "extension.enable",
  "extension.disable",
  "extension.purge",
] as const satisfies readonly AdminJobType[];
