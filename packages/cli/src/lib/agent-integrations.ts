import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { dockerCompose } from "./docker";
import { repoPaths, resolveInvocationPath } from "./paths";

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
  "catalogIntegration.settle",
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
      try {
        const status = await client.lookup(operation, operationKey, { execution });
        if (status.state === "succeeded") return status.result as OpsResultFor<K>;
        if (!["queued", "running", "termination_pending"].includes(status.state))
          throw new Error(
            `The operations agent could not complete ${operation.kind} (${status.state})`,
          );
        submitted = { execution: "async", operationId: status.operationId } as typeof submitted;
        break;
      } catch {
        await new Promise((done) => setTimeout(done, 500));
      }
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

/** Install `source` as an operator integration through the local agent. */
export async function installThroughLocalAgent(source: IntegrationSource): Promise<string> {
  const client = localAgentClient();
  const inspected = await run(client, { kind: "catalogIntegration.inspect", source });
  if (!inspected.valid || !inspected.integrationId) {
    throw new Error(inspected.problems.join("; ") || "The integration archive is not valid");
  }
  const published = await run(client, {
    kind: "catalogIntegration.publish",
    integrationId: inspected.integrationId,
    source,
  });
  // The operator's install is complete once published; nothing else depends on it.
  await run(client, {
    kind: "catalogIntegration.settle",
    integrationId: published.integrationId,
    transactionId: published.transactionId,
    outcome: "commit",
  });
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

/** Run the fixed CLI in the agent's container, passing its output through. */
async function fixedCli(args: string[]): Promise<void> {
  const result = await dockerCompose(["exec", "-T", "ops-agent", "node", "dist/cli.mjs", ...args]);
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  if (result.exitCode !== 0) {
    throw new Error("The operations agent did not complete the change; see its output above");
  }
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
  if (/^https:\/\//.test(options.source) && options.artifact) {
    if (!options.sha256) throw new Error("An https artifact needs --sha256");
    await fixedCli([
      "integrations",
      "install",
      options.source,
      "--artifact",
      "--sha256",
      options.sha256,
    ]);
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
    const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (options.sha256 && options.sha256.toLowerCase() !== sha256) {
      throw new Error(`Artifact sha256 mismatch: expected ${options.sha256}, got ${sha256}`);
    }
    const uploads = coreServices.integrationUploadsDirectory(repoPaths().infraDir);
    mkdirSync(uploads, { recursive: true, mode: 0o700 });
    const upload = join(uploads, `${sha256}.tar.gz`);
    copyFileSync(archive, upload);
    try {
      await fixedCli(["integrations", "install", "--upload", sha256]);
    } finally {
      rmSync(upload, { force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function removeThroughAgentContainer(integrationId: string): Promise<void> {
  await fixedCli(["integrations", "remove", integrationId]);
}
