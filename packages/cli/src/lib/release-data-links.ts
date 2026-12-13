/**
 * The data links of a host update: `update apply` and `update finish` apply
 * the links of the generation a committed update made current, under the
 * host lease they hold, when they differ from the original generation's. An
 * update the agent started has a maintenance, whose links the agent and
 * converge own; a host update has none, so the host command applies them.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson, type ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { applyGeneratedHardlinks } from "./hardlinks";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The JSON of a generation's hardlink plan, or null when it cannot be read. */
function hardlinkPlanOf(infraDir: string, revisionId: string): string | null {
  try {
    const directory = dirname(services.configurationGenerationComposeFile(infraDir, revisionId));
    return canonicalJson(
      JSON.parse(readFileSync(join(directory, services.GENERATED_HARDLINK_PLAN_FILE), "utf8")),
    );
  } catch {
    return null;
  }
}

/** Applies the current generation's data links under the held lease; a line saying what it did. */
export async function applyCurrentDataLinks(
  rootDir: string,
  expectedRevisionId: string,
): Promise<string> {
  const linked = await applyGeneratedHardlinks({
    rootDir,
    prune: true,
    requirePlan: true,
    expectedRevisionId,
  });
  return linked.applied
    ? `Applied the new configuration's data links: ${linked.linked} linked, ${linked.skipped} already linked, ${linked.pruned} stale file${linked.pruned === 1 ? "" : "s"} pruned.`
    : "The new configuration's data links needed no change.";
}

/**
 * Applies the data links of the generation a committed update made current,
 * when they differ from the original generation's, as the agent does after a
 * release maintenance. Never fails the update: links not applied are named
 * with the command that applies them.
 */
export async function applyChangedDataLinks(
  rootDir: string,
  update: ReleaseUpdateRecord,
  applyLinks: typeof applyCurrentDataLinks,
): Promise<string[]> {
  const infraDir = join(rootDir, "infra", "docker");
  const owed = (reason: string) => [
    `The new configuration's data links were not applied: ${reason} Run openmapx data link once data-manager answers.`,
  ];
  let committed: string | null = null;
  try {
    committed =
      services.readReleaseProgress(infraDir, update.updateId)?.committedRevisionId ?? null;
  } catch {
    committed = null;
  }
  if (!committed || services.currentConfigurationGeneration(infraDir) !== committed)
    return owed("the committed configuration is not current.");
  const current = hardlinkPlanOf(infraDir, committed);
  if (current === null) return owed("the committed configuration's link plan cannot be read.");
  if (current === hardlinkPlanOf(infraDir, update.from.revisionId)) return [];
  try {
    // Recheck the revision under the writer lock in case a render won the race.
    return [await applyLinks(rootDir, committed)];
  } catch (error) {
    return owed(messageOf(error));
  }
}
