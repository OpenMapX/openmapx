/**
 * Runs a candidate's release helper in `plan` mode: no lease and no effect
 * beyond the helper's own `plan.json`. The launch arguments are those of
 * interface version 1; the helper is the candidate's verified image, never
 * pulled.
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type ReleaseHelperLaunchFacts,
  releaseHelperContainerName,
  releaseHelperRunArgs,
} from "@openmapx/core/build-artifacts";
import {
  type ReleasePlanRecord,
  type ReleaseUpdateRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { inspectAgentContainer } from "./configuration-handoff";
import type { OwnedServiceResolver } from "./owned-services";
import type { DockerCommandContext, DockerCommandRunner } from "./release-images";

/** How long a plan may take before its helper is stopped. */
export const RELEASE_PLAN_TIMEOUT_MS = 600_000;
const COMMAND_TIMEOUT_MS = 60_000;
const STDERR_LINE_LENGTH = 512;

/**
 * The running agent's container: the one running service container of the
 * stack's `ops-agent`, never a `compose run` one-off, which the owned-service
 * inventory also verifies as created by a retained generation with the image
 * that generation names.
 */
export async function agentLaunchFacts(
  runDocker: DockerCommandRunner,
  ownedServices: OwnedServiceResolver,
  rootDir: string,
  context: DockerCommandContext,
): Promise<ReleaseHelperLaunchFacts> {
  const ids = (
    await runDocker(
      [
        "container",
        "ls",
        "--no-trunc",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${services.STACK_PROJECT}`,
        "--filter",
        "label=com.docker.compose.service=ops-agent",
        "--filter",
        "label=com.docker.compose.oneoff=False",
        "--filter",
        "status=running",
      ],
      context,
    )
  )
    .split(/\s+/)
    .filter(Boolean);
  const [containerId] = ids;
  const owned = (await ownedServices.inspectOwnedServices(context.signal)).find(
    (row) => row.serviceId === "ops-agent",
  );
  if (
    ids.length !== 1 ||
    !containerId ||
    !/^[a-f0-9]{64}$/.test(containerId) ||
    owned?.containerId !== containerId ||
    owned.state !== "running"
  )
    throw new Error("The running operations agent's container could not be identified");
  const facts = await inspectAgentContainer(runDocker, containerId, rootDir, context.signal);
  if (facts.imageId !== owned.provenance.imageId)
    throw new Error("The running operations agent's container could not be identified");
  return {
    user: facts.user,
    groups: facts.groups,
    dockerSocketSource: facts.dockerSocketSource,
    rootMounts: facts.rootMounts,
  };
}

function lastLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
    ?.slice(0, STDERR_LINE_LENGTH);
}

/**
 * Writes `release-updates/plans/<canonical hex>/attempt.json` with the
 * negotiated `version`, starts the candidate's helper, waits for it to exit
 * (stopping it with `docker stop -t 60` after `timeoutMs`), reads the
 * `plan.json` it wrote and removes the container. A non-zero exit fails with
 * the helper's last line on its standard error.
 */
export async function planCandidateRelease(input: {
  infraDir: string;
  rootDir: string;
  helperImageId: string;
  version: number;
  to: ReleaseUpdateRecord["to"];
  runDocker: DockerCommandRunner;
  ownedServices: OwnedServiceResolver;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<ReleasePlanRecord> {
  const { runDocker, signal } = input;
  signal.throwIfAborted();
  const command = (): DockerCommandContext => ({
    signal: AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]),
    emitLog: () => {},
  });
  const directory = services.releasePlanDirectory(input.infraDir, input.to.manifestDigest);
  const attemptFile = join(directory, "attempt.json");
  const planFile = join(directory, "plan.json");
  const attemptId = randomUUID();
  const name = releaseHelperContainerName(attemptId);
  const facts = await agentLaunchFacts(runDocker, input.ownedServices, input.rootDir, command());
  services.writeReleaseRecordAtomically(attemptFile, {
    version: input.version,
    attemptId,
    mode: "plan",
    to: input.to,
  });
  // A plan of an earlier attempt is never read as this one's.
  rmSync(planFile, { force: true });
  try {
    await runDocker(
      releaseHelperRunArgs(facts, {
        rootDir: input.rootDir,
        attemptId,
        attemptFile,
        helperImageId: input.helperImageId,
      }),
      command(),
    );
    const deadline = AbortSignal.timeout(input.timeoutMs ?? RELEASE_PLAN_TIMEOUT_MS);
    let exitCode: number | null;
    try {
      // Anything but a plain exit status, such as empty output, is a failure.
      const status = (
        await runDocker(["container", "wait", name], {
          signal: AbortSignal.any([signal, deadline]),
          emitLog: () => {},
        })
      ).trim();
      exitCode = /^\d+$/.test(status) ? Number(status) : null;
    } catch (error) {
      if (!deadline.aborted && !signal.aborted) throw error;
      await runDocker(["container", "stop", "-t", "60", name], {
        signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS + 60_000),
        emitLog: () => {},
      }).catch(() => undefined);
      signal.throwIfAborted();
      throw new Error("The release helper did not finish its plan within ten minutes");
    }
    if (exitCode !== 0) {
      let stderr = "";
      await runDocker(["container", "logs", "--tail", "20", name], {
        ...command(),
        emitLog: (stream, message) => {
          if (stream === "stderr") stderr += message;
        },
      }).catch(() => undefined);
      const line = lastLine(stderr);
      throw new Error(
        `The release helper could not plan the update (exit ${exitCode ?? "unknown"})${line ? `: ${line}` : ""}`,
      );
    }
    const plan = releasePlanRecordSchema.parse(services.readReleaseRecord(planFile));
    if (plan.version !== input.version)
      throw new Error("The release helper's plan uses another interface version");
    return plan;
  } finally {
    await runDocker(["container", "rm", "--force", name], {
      signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
      emitLog: () => {},
    }).catch(() => undefined);
  }
}
