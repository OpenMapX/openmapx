import { z } from "zod/v4";

const fixtureClasses = ["small-region", "large-country", "multi-continent"] as const;
const positive = z.int().positive();
const percent = z.number().min(0).max(100);
const description = z.string().trim().min(1).max(256);
const attempt = {
  id: description,
  inputClass: z.enum([...fixtureClasses, "planet"]),
  pinsHash: z.string().regex(/^[a-f0-9]{64}$/),
  host: z.strictObject({
    cpu: description,
    cores: positive,
    memoryGb: z.number().positive(),
    disk: description,
  }),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
};
const failedAttempt = z.strictObject({ ...attempt, outcome: z.literal("failed") });
const benchmark = z
  .strictObject({
    ...attempt,
    outcome: z.literal("completed"),
    datasetAt: z.iso.datetime(),
    downloadBytes: positive,
    buildDurationMs: positive,
    peakRssBytes: positive,
    peakCpuPercent: z.number().positive(),
    temporaryDiskBytes: positive,
    finalDiskBytes: positive,
    providerCount: positive,
    firstQueryMs: z.number().positive(),
    queryP95Ms: z.number().positive(),
    probeDurationMs: positive,
    rollbackDurationMs: positive.optional(),
    forcedRollbackPassed: z.boolean().optional(),
    failedFeedPercent: percent,
    finalDiskHeadroomPercent: percent,
  })
  .superRefine((run, ctx) => {
    const finish = Date.parse(run.finishedAt);
    if (
      Date.parse(run.datasetAt) > finish ||
      finish - Date.parse(run.startedAt) !== run.buildDurationMs
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Inconsistent dataset, build or completion timestamps",
      });
    }
    if ((run.rollbackDurationMs === undefined) !== (run.forcedRollbackPassed === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Rollback duration and result must be supplied together",
      });
    }
  });

export type PlanetBenchmarkRun = z.infer<typeof benchmark>;
const report = z.strictObject({
  runs: z.array(
    z
      .discriminatedUnion("outcome", [benchmark, failedAttempt])
      .refine(
        (run) =>
          Date.parse(run.finishedAt) >= Date.parse(run.startedAt) &&
          Date.parse(run.finishedAt) <= Date.now(),
        "Invalid attempt interval",
      ),
  ),
  slo: z.strictObject({
    maximumBuildDurationMs: positive,
    maximumDatasetAgeMs: positive,
    maximumQueryP95Ms: positive,
    maximumRollbackDurationMs: positive,
    maximumFailedFeedPercent: percent,
    minimumDiskHeadroomPercent: percent,
  }),
});

/** Evaluate supplied measurements only. No capability registration or rollout decision. */
export function evaluatePlanetAcceptance(input: unknown) {
  const parsed = report.safeParse(input);
  if (!parsed.success)
    return {
      meetsCriteria: false,
      blockers: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      acceptedBuildIds: [],
    };
  const { runs, slo } = parsed.data;
  const blockers: string[] = [];
  if (new Set(runs.map((run) => run.id)).size !== runs.length)
    blockers.push("Run IDs must be unique");
  for (const scope of fixtureClasses) {
    if (
      !runs.some(
        (run) =>
          run.inputClass === scope &&
          run.outcome === "completed" &&
          run.forcedRollbackPassed === true,
      )
    )
      blockers.push(`Missing ${scope} fixture with successful rollback`);
  }
  const planets = runs
    .filter((run) => run.inputClass === "planet")
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  const [last, previous] = planets;
  if (!last || !previous) blockers.push("Two full builds are required");
  else if (previous.outcome === "failed" || last.outcome === "failed")
    blockers.push("One of the latest planet attempts failed");
  else {
    if (
      new Set(planets.map((run) => Date.parse(run.finishedAt))).size !== planets.length ||
      Date.parse(previous.finishedAt) > Date.parse(last.startedAt)
    )
      blockers.push(
        "Planet build order must be unambiguous and consecutive builds must not overlap",
      );
    if (
      previous.pinsHash !== last.pinsHash ||
      JSON.stringify(previous.host) !== JSON.stringify(last.host)
    )
      blockers.push("The latest builds must use the same host profile and pins");
    const pair = [previous, last];
    for (const run of pair) {
      if (run.buildDurationMs > slo.maximumBuildDurationMs)
        blockers.push(`${run.id}: build duration`);
      if (Date.parse(run.finishedAt) - Date.parse(run.datasetAt) > slo.maximumDatasetAgeMs)
        blockers.push(`${run.id}: dataset age`);
      if (run.queryP95Ms > slo.maximumQueryP95Ms) blockers.push(`${run.id}: query p95`);
      if (run.failedFeedPercent > slo.maximumFailedFeedPercent)
        blockers.push(`${run.id}: failed feeds`);
      if (run.finalDiskHeadroomPercent < slo.minimumDiskHeadroomPercent)
        blockers.push(`${run.id}: disk headroom`);
    }
    const rollbacks = pair.filter((run) => run.forcedRollbackPassed !== undefined);
    if (
      !rollbacks.length ||
      rollbacks.some(
        (run) =>
          !run.forcedRollbackPassed ||
          run.rollbackDurationMs === undefined ||
          run.rollbackDurationMs > slo.maximumRollbackDurationMs,
      )
    )
      blockers.push("Exercise and pass forced rollback within the SLO on the latest pair");
  }
  return {
    meetsCriteria: blockers.length === 0,
    blockers,
    acceptedBuildIds: !blockers.length && previous && last ? [previous.id, last.id] : [],
  };
}
