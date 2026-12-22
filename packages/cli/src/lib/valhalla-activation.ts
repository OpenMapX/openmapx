import { join } from "node:path";
import {
  agentStoreLeases,
  leaseNodeForward,
  readGenerationHardlinkPlan,
  sameExecution,
} from "@openmapx/core/build-artifacts";
import { opsExecutionBudget } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { Command } from "commander";
import { z } from "zod";
import { stageStreetBoundaries } from "./active-coverage";
import { streetLinksCurrent } from "./check-facts";
import { cliControlContext } from "./control-context";
import { assertCliDeploymentSecrets } from "./deployment-secret-policy";
import { dockerCompose, dockerComposeStream } from "./docker";
import { cliAcquisitionOptions, cliProcessOptions } from "./execution-deadline";
import { currentHostLease, withHostTargets } from "./host-effect";
import { openUpdateRefusal } from "./open-update-guard";
import { formatBytes, log } from "./output";
import { repoPaths } from "./paths";

const CONFIRM_MS = 15 * 60_000;
const token = /^\d{13}\.[a-f0-9]{64}$/;
const helper = ["run", "--rm", "--no-deps", "--pull", "never", "-T", "valhalla"];
const previewSchema = z.strictObject({
  approval: z.string().regex(token),
  files: z
    .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\.pbf$/))
    .min(1)
    .max(256),
  startedAt: z.number().int().positive().max(8.64e15).nullable(),
  previous: z.enum(["none", "building", "publishing", "completed", "failed"]),
  minimum: z.number().int().positive(),
  available: z.number().int().nonnegative(),
});

function guard(infra: string) {
  services.assertNoRestoreInProgress(infra);
  const refusal = openUpdateRefusal(infra, "data activate-valhalla");
  if (refusal) throw Error(refusal);
  const revision = services.currentConfigurationGeneration(infra);
  if (
    !revision ||
    !readGenerationHardlinkPlan(infra, revision).plan.some(
      (entry) =>
        entry.consumerService === "valhalla" &&
        entry.dataType === "osm-pbf" &&
        entry.source === "data/osm" &&
        entry.target === "data/valhalla/osm-pbf",
    )
  )
    throw Error("Enable Valhalla and run openmapx compose render first.");
  if (!streetLinksCurrent(infra, "valhalla"))
    throw Error("Check the street extracts and run openmapx data link before activation.");
  return revision;
}

// Inspect and consume inside the same filesystem view. Host and container inode
// numbers need not agree. Compose reads only the installed generation.
async function preview(infra: string, expires: number) {
  const revision = guard(infra);
  const result = await dockerCompose([...helper, "preview-streets", revision, String(expires)]);
  if (result.exitCode !== 0 || !result.stdout)
    throw Error(
      "Cannot inspect the graph. Check managed tile settings and run openmapx compose pull valhalla.",
    );
  const plan = previewSchema.parse(JSON.parse(result.stdout));
  if (guard(infra) !== revision || !plan.approval.startsWith(`${expires}.`))
    throw Error("Valhalla configuration changed. Preview again.");
  if (plan.available < plan.minimum)
    throw Error(
      `Valhalla requires at least ${formatBytes(plan.minimum)} free. Available ${formatBytes(plan.available)}.`,
    );
  return { revision, ...plan };
}

async function activate(infra: string, approval: string) {
  const expires = Number(approval.split(".")[0]);
  if (!token.test(approval) || expires <= Date.now() || expires > Date.now() + CONFIRM_MS)
    throw Error("Invalid or expired Valhalla approval. Preview again.");
  const budgetMs = cliProcessOptions(opsExecutionBudget("data.update").processMs).timeout;
  const code = await withHostTargets(
    {
      kind: "data.activate-valhalla",
      targets: ["valhalla"],
      budgetMs,
      // A Compose transport failure can leave a one-off container running.
      outcomeOf: (exit: number) =>
        exit === 0 ? "committed" : exit === 78 ? "contained" : "unknown",
    },
    async () => {
      const plan = await preview(infra, expires);
      if (approval !== plan.approval)
        throw Error("Graph inputs or settings changed. Preview again.");
      const ps = await dockerCompose(["ps", "--all", "--format", "{{.State}}", "valhalla"]);
      if (ps.exitCode !== 0 || !["", "exited"].includes(ps.stdout.trim()))
        throw Error("Schedule downtime and run openmapx services stop valhalla before approval.");
      const held = currentHostLease();
      if (!held) throw Error("Missing host authority.");
      const release = await services.acquireConfigurationOwnership(
        infra,
        cliAcquisitionOptions().signal,
      );
      try {
        const lease = await agentStoreLeases(infra, "host-cli").read(held.leaseId);
        if (
          !lease ||
          !sameExecution(lease.owner, held.owner) ||
          !leaseNodeForward(lease, null, Date.now()) ||
          expires <= Date.now() ||
          guard(infra) !== plan.revision
        )
          throw Error("Valhalla activation authority changed.");
        stageStreetBoundaries(join(infra, "data"), plan.files);
      } finally {
        release();
      }
      return await dockerComposeStream([
        ...helper,
        "activate-streets",
        plan.revision,
        approval,
        String(held.owner.deadlineAt),
      ]).catch(() => 1);
    },
  );
  if (code === 78)
    throw Error("Graph activation failed. Inspect the last attempt before retrying.");
  if (code !== 0)
    throw Error("Graph activation outcome unknown. Check openmapx control status before recovery.");
  log.ok("Graph prepared. Run openmapx services start valhalla and verify a local route.");
}

export function registerValhallaActivation(data: Command): void {
  data
    .command("activate-valhalla")
    .description("Inspect linked streets or explicitly rebuild the stopped Valhalla graph")
    .option("--approve <token>", "Approve replacement using the exact token from the preview")
    .action(async ({ approve }: { approve?: string }) => {
      if (cliControlContext() || currentHostLease() || process.env.OPENMAPX_CONTROL_CHILD)
        throw Error("Valhalla activation requires a standalone host command.");
      assertCliDeploymentSecrets();
      const { infraDir } = repoPaths();
      if (approve !== undefined) return activate(infraDir, approve);
      const plan = await preview(infraDir, Date.now() + CONFIRM_MS);
      const started = plan.startedAt ? ` (started ${new Date(plan.startedAt).toISOString()})` : "";
      log.info(
        `Linked streets: ${plan.files.join(", ")}. Last attempt: ${plan.previous}${started}.`,
      );
      log.info(
        `At least ${formatBytes(plan.minimum)} free required. Available ${formatBytes(plan.available)}.`,
      );
      log.warn(
        "Stop Valhalla for the entire build. Approval replaces the graph and clears incompatible traffic. Keep separate recovery inputs. Instance backups omit routing graphs.",
      );
      log.info(
        `To approve within 15 minutes run openmapx data activate-valhalla --approve ${plan.approval}`,
      );
    });
}
