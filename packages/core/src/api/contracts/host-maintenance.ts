import type { AdminJobType } from "../../jobs/vocabulary";

/** Advisory UI/CLI exclusion list; server writer admission remains authoritative. */
export const HOST_MUTATING_JOB_TYPES = [
  "data.operation.run",
] as const satisfies readonly AdminJobType[];
