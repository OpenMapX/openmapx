import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isComponentId } from "@openmapx/core/component-id";
import {
  createControlRootOperationKey,
  OpsClient,
  type OpsOperation,
  type OpsOperationKind,
  type OpsResultFor,
  opsExecutionBudget,
} from "@openmapx/core/ops";
import { services as coreServices, gitShallowClone } from "@openmapx/core/server";
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { execa } from "execa";
import { appendControlAudit } from "./control-audit";
import { dockerCompose } from "./docker";
import { cliProcessOptions } from "./execution-deadline";
import {
  installedCommandContainer,
  withInstalledCommandSignals,
} from "./installed-command-container";
import { log } from "./output";
import { repoPaths, resolveInvocationPath } from "./paths";
import { sha256File } from "./sha256-file";

/**
 * Installed integrations belong to the operations agent: it alone writes
 * its integration store and records what it installed, and it loads nothing
 * else. Its fixed CLI asks it over its own port; the host CLI runs that fixed
 * CLI in the agent's container.
 */

type IntegrationSource = coreServices.IntegrationSource;

/**
 * Whether this is the operations agent's fixed CLI, inside its container. The
 * host's `openmapx` launcher runs the same bundled CLI from the same image,
 * but as the host CLI: it names itself in `OPENMAPX_LAUNCHER_VERSION`, which
 * the agent never sets.
 */
export function runsInAgent(): boolean {
  return (
    coreServices.embeddedBuiltInIntegrationManifests() !== null &&
    process.env.OPENMAPX_LAUNCHER_VERSION === undefined
  );
}

function localAgentClient(): OpsClient {
  const tokenFile = process.env.OPS_AGENT_API_TOKEN_FILE?.trim();
  if (!tokenFile) throw new Error("The operations agent's token file is not configured");
  return new OpsClient({
    baseUrl: `http://127.0.0.1:${process.env.PORT?.trim() || "4300"}`,
    tokenFile,
  });
}

const CATALOG_KINDS = new Set([
  "catalogIntegration.inspect",
  "catalogIntegration.publish",
  "catalogIntegration.remove",
]);
async function run<K extends OpsOperationKind>(
  client: OpsClient,
  operation: Extract<OpsOperation, { kind: K }>,
): Promise<OpsResultFor<K>> {
  if (!CATALOG_KINDS.has(operation.kind)) throw new Error("Unsupported catalog operation");
  const requestedDeadlineAt = Date.now() + opsExecutionBudget(operation.kind).processMs;
  const operationKey = createControlRootOperationKey({
    notAfter: requestedDeadlineAt,
    nonce: randomBytes(16),
  });
  const execution = { requestedDeadlineAt };
  let submitted: Awaited<ReturnType<typeof client.execute<K>>>;
  try {
    // The local API bearer identifies this caller truthfully. The agent retains
    // its own normal root; this CLI does not invent an API database job parent.
    submitted = await client.execute(operation, { operationKey, execution });
  } catch (error) {
    // An ambiguous response never authorizes another submission. Observe the
    // exact original body/key, including when the agent is still unreachable.
    for (;;) {
      if (Date.now() >= requestedDeadlineAt) throw error;
      const status = await client.lookup(operation, operationKey, { execution }).catch(() => null);
      if (!status) {
        await new Promise((done) => setTimeout(done, 500));
        continue;
      }
      if (status.state === "succeeded") return status.result as OpsResultFor<K>;
      if (!["queued", "running", "termination_pending"].includes(status.state))
        throw new Error(
          `The operations agent could not complete ${operation.kind} (${status.state})`,
        );
      submitted = { execution: "async", operationId: status.operationId } as typeof submitted;
      break;
    }
  }
  if (submitted.execution === "sync") return submitted.value as OpsResultFor<K>;
  for (;;) {
    const status = await client.status(operation.kind, submitted.operationId);
    if (status.state === "succeeded") return status.result as OpsResultFor<K>;
    if (!["queued", "running", "termination_pending"].includes(status.state)) {
      throw new Error(
        `The operations agent could not complete ${operation.kind} (${status.state})`,
      );
    }
    if (Date.now() >= requestedDeadlineAt)
      throw new Error(
        `The original ${operation.kind} deadline expired; reconcile its retained receipt`,
      );
    await new Promise((done) => setTimeout(done, 500));
  }
}

/** Only the fixed CLI returns these two definite no-change results. */
export const INTEGRATION_COMMAND_EXIT = { inspectionRefused: 3, alreadyAbsent: 4 } as const;

export class IntegrationInspectionRefused extends Error {
  constructor() {
    super("Nothing was installed. Check the archive, its SHA-256 and the integration manifest.");
  }
}

/** Install `source` as an operator integration through the local agent. */
export async function installThroughLocalAgent(source: IntegrationSource): Promise<string> {
  const client = localAgentClient();
  const inspected = await run(client, { kind: "catalogIntegration.inspect", source });
  if (!inspected.valid || !inspected.integrationId) {
    throw new IntegrationInspectionRefused();
  }
  const published = await run(client, {
    kind: "catalogIntegration.publish",
    integrationId: inspected.integrationId,
    source,
  });
  // Publication commits a standalone install. Only extension packages
  // have a database transaction to settle after they publish.
  return published.integrationId;
}

export async function removeThroughLocalAgent(integrationId: string): Promise<boolean> {
  return (await run(localAgentClient(), { kind: "catalogIntegration.remove", integrationId }))
    .removed;
}

/** Whether the stack's operations agent container is running. */
export async function agentContainerRunning(): Promise<boolean> {
  const result = await dockerCompose(["ps", "--status", "running", "--services"]);
  return result.exitCode === 0 && result.stdout.split("\n").includes("ops-agent");
}

/** Resolve once and address the verified container directly. Keep URLs and
 * arbitrary child diagnostics out of the host audit and the terminal. */
async function fixedCli(
  args: string[],
  change:
    | { action: "integration.install"; sha256: string }
    | { action: "integration.remove"; integrationId: string },
): Promise<void> {
  const { infraDir } = repoPaths();
  const id = await installedCommandContainer(infraDir, "ops-agent");
  if (!id)
    throw new Error("Cannot verify a single healthy operations agent for this installation.");
  if (coreServices.openReleaseUpdate(infraDir))
    throw new Error("An update is open. Run openmapx update status.");
  const options = cliProcessOptions();
  appendControlAudit(infraDir, { ...change, phase: "requested" });
  let phase: "committed" | "unconfirmed" | "refused" | "unchanged" = "unconfirmed";
  let output: string;
  try {
    const result = await withInstalledCommandSignals(options.cancelSignal, (cancelSignal) =>
      execa("docker", ["exec", id, "node", "dist/cli.mjs", ...args], {
        ...options,
        cancelSignal,
        env: coreServices.composeEnvironment(),
        extendEnv: false,
        stderr: "ignore",
        reject: false,
      }),
    );
    if (
      change.action === "integration.install" &&
      result.exitCode === INTEGRATION_COMMAND_EXIT.inspectionRefused
    ) {
      phase = "refused";
      throw new IntegrationInspectionRefused();
    }
    if (
      change.action === "integration.remove" &&
      result.exitCode === INTEGRATION_COMMAND_EXIT.alreadyAbsent
    ) {
      phase = "unchanged";
      log.info(`${change.integrationId} was not installed.`);
      return;
    }
    if (result.exitCode !== 0 || typeof result.stdout !== "string") throw new Error();
    output = result.stdout;
    phase = "committed";
  } catch (error) {
    if (error instanceof IntegrationInspectionRefused) throw error;
    throw new Error(
      "The operations agent did not confirm the change. Check Local integrations on the Extensions page before retrying.",
    );
  } finally {
    try {
      appendControlAudit(infraDir, { ...change, phase });
    } catch {
      log.warn("The host control audit could not record the result.");
    }
  }
  if (output) process.stdout.write(`${output}\n`);
}

export interface HostInstallOptions {
  source: string;
  artifact?: boolean;
  sha256?: string;
  ref?: string;
}

/**
 * Hand an install to the agent. An https artifact pinned with `--sha256` is
 * fetched by the agent itself. Anything else (a local directory, a local
 * archive or a Git source) is packaged here into an archive, which goes into
 * the agent's state directory, where only this account and the agent can
 * write; the agent records its SHA-256.
 */
export async function installThroughAgentContainer(options: HostInstallOptions): Promise<void> {
  if (options.artifact && !/^[a-f0-9]{64}$/i.test(options.sha256 ?? ""))
    throw new Error("Check the archive and supply its SHA-256 with --sha256.");
  if (/^https:\/\//.test(options.source) && options.artifact && options.sha256) {
    await fixedCli(
      [
        "integrations",
        "install",
        coreServices.canonicalExtensionLocator(options.source),
        "--artifact",
        "--sha256",
        options.sha256,
      ],
      { action: "integration.install", sha256: options.sha256.toLowerCase() },
    );
    return;
  }
  const work = mkdtempSync(join(tmpdir(), "openmapx-integration-upload-"));
  try {
    let archive: string;
    if (options.artifact) {
      archive = resolveInvocationPath(options.source);
      if (!statSync(archive).isFile()) throw new Error(`${options.source} is not a file`);
    } else {
      const directory = /^(github:|https:\/\/|git@)/.test(options.source)
        ? await gitShallowClone({
            url: options.source.startsWith("github:")
              ? `https://github.com/${options.source.slice("github:".length)}.git`
              : options.source,
            ref: options.ref,
            targetDir: join(work, "clone"),
          })
        : resolveInvocationPath(options.source);
      archive = join(work, "integration.tar.gz");
      await packageIntegration({ rootDir: repoPaths().root, source: directory, outFile: archive });
    }
    const sha256 = await sha256File(archive);
    if (options.sha256 && options.sha256.toLowerCase() !== sha256) {
      throw new Error(`Artifact sha256 mismatch: expected ${options.sha256}, got ${sha256}`);
    }
    const uploads = coreServices.integrationUploadsDirectory(repoPaths().infraDir);
    mkdirSync(uploads, { recursive: true, mode: 0o700 });
    const upload = join(uploads, `${sha256}.tar.gz`);
    copyFileSync(archive, upload);
    try {
      await fixedCli(["integrations", "install", "--upload", sha256], {
        action: "integration.install",
        sha256,
      });
    } finally {
      rmSync(upload, { force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function removeThroughAgentContainer(integrationId: string): Promise<void> {
  if (!isComponentId(integrationId)) throw new Error("Invalid integration ID.");
  await fixedCli(["integrations", "remove", integrationId], {
    action: "integration.remove",
    integrationId,
  });
}
