import { readFileSync } from "node:fs";
import {
  type AdminExtensionInstallRequest,
  type AdminExtensionPreviewRequest,
  HOST_EXTENSION_REQUEST_BYTES,
  HOST_EXTENSION_RESPONSE_BYTES,
  type HostExtensionRequest,
  type HostExtensionResponse,
  hostExtensionRequestSchema,
  hostExtensionResponseSchema,
} from "@openmapx/core/api-contracts";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";
import { appendControlAudit } from "./control-audit";
import { cliProcessOptions } from "./execution-deadline";
import { hostOnlyRefusal } from "./host-only";
import { log } from "./output";
import { repoPaths } from "./paths";

/** Only locally authored messages may reach the terminal. */
export class HostExtensionError extends Error {}
const REFUSALS = {
  invalid: "The extension request is invalid.",
  "already-enabled": "This extension is already enabled.",
  "already-disabled": "This extension is already disabled.",
  "erasures-pending":
    "This extension has pending erasure requests. Resolve them before removing it with --keep-data.",
  "not-retained": "There is no retained data to purge for this extension.",
  recovery: "An earlier change needs recovery. Check Admin → Activity for the job.",
  unavailable:
    "The installed API could not verify the extension request. Check the API and operations agent.",
  busy: "An operation is already in progress. Check Admin → Activity before trying again.",
  "not-offered": "The catalog does not offer this extension. Check the ID and refresh the catalog.",
  "not-installed": "This extension is not installed.",
  "already-installed": "This extension is already installed.",
  review: "Review the extension again with openmapx ext preview and use its confirmation.",
  settings:
    "Check the extension settings against the review. Pass secrets through a settings file or standard input.",
  revoked: "This version is withdrawn or covered by a critical advisory.",
  incompatible: "This extension is incompatible with the installed release.",
  "update-open": "A release update is open. Run openmapx update status on the host.",
} satisfies Record<Extract<HostExtensionResponse, { outcome: "refused" }>["reason"], string>;
const UNKNOWN = "The API did not confirm the result. Check Admin → Activity before trying again.";
const UNAVAILABLE =
  "Cannot verify a single healthy API container from this installation's applied configuration. Check the stack on this host.";

function checkUpdate(infraDir: string) {
  if (services.openReleaseUpdate(infraDir)) throw new HostExtensionError(REFUSALS["update-open"]);
}

/** Never send even a preview URL to another Compose project's container.
 * An unrelated configuration change can leave the same API running. Match
 * its image to the applied configuration and exec by the inspected full id. */
async function installedApi(infraDir: string): Promise<string> {
  checkUpdate(infraDir);
  const revision = services.currentConfigurationGeneration(infraDir);
  if (!revision) throw new HostExtensionError(UNAVAILABLE);
  const file = services.configurationGenerationComposeFile(infraDir, revision);
  const reference = services.configurationImageReference(readFileSync(file, "utf8"), "api");
  const pin = services.readServiceReleaseImageSelection(infraDir, "api").imageReference;
  if (pin !== null && pin !== reference) throw new HostExtensionError(UNAVAILABLE);
  const containers = (await stackContainers(infraDir)).filter((c) => c.serviceId === "api");
  const api = containers[0];
  const id = api?.containerId;
  if (containers.length !== 1 || !api || !id || !/^[0-9a-f]{64}$/.test(id))
    throw new HostExtensionError(UNAVAILABLE);
  const image = await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference]);
  if (!/^sha256:[0-9a-f]{64}$/.test(image) || image !== api.imageId)
    throw new HostExtensionError(UNAVAILABLE);
  const status = await helperDocker([
    "container",
    "inspect",
    "--format",
    "{{.State.Health.Status}}",
    id,
  ]);
  if (status !== "healthy" || services.currentConfigurationGeneration(infraDir) !== revision)
    throw new HostExtensionError(UNAVAILABLE);
  checkUpdate(infraDir);
  return id;
}

async function send(request: HostExtensionRequest) {
  const refusal = hostOnlyRefusal(`ext ${request.action}`);
  if (refusal) throw new HostExtensionError(refusal);
  const parsed = hostExtensionRequestSchema.safeParse(request);
  if (!parsed.success) throw new HostExtensionError(REFUSALS.invalid);
  const input = JSON.stringify(parsed.data);
  if (Buffer.byteLength(input) > HOST_EXTENSION_REQUEST_BYTES)
    throw new HostExtensionError(REFUSALS.invalid);
  const action = `extension.${request.action}`;
  let infraDir: string;
  let id: string;
  let options: ReturnType<typeof cliProcessOptions>;
  let deadline: number;
  try {
    infraDir = repoPaths().infraDir;
    id = await installedApi(infraDir);
    // Docker can leave the exec process running after its client exits.
    // Bound the command itself and leave time to receive its final response.
    const start = Date.now();
    options = cliProcessOptions(180_000);
    deadline = start + (options.timeout ?? 180_000) - 5_000;
    if (deadline <= Date.now()) {
      throw new HostExtensionError(
        "Too little time remains for the extension request. Nothing was sent.",
      );
    }
    if (request.action !== "preview") appendControlAudit(infraDir, { action, phase: "requested" });
  } catch (error) {
    if (error instanceof HostExtensionError) throw error;
    throw new HostExtensionError(
      "Could not verify the installation or write its control audit. Nothing was sent.",
    );
  }
  const recordFailure = (reason?: keyof typeof REFUSALS) => {
    if (request.action === "preview") return;
    try {
      appendControlAudit(
        infraDir,
        reason ? { action, phase: "refused", reason } : { action, phase: "unconfirmed" },
      );
    } catch {
      log.warn("The host control audit could not record the result.");
    }
  };
  let response: HostExtensionResponse;
  const interrupted = new AbortController();
  const stop = () => interrupted.abort();
  // Keep the listeners until execa has settled. With once(), signal-exit
  // can see only its own listener and re-raise the signal before we audit.
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const cancelSignal = options.cancelSignal
      ? AbortSignal.any([options.cancelSignal, interrupted.signal])
      : interrupted.signal;
    const result = await execa(
      "docker",
      [
        "exec",
        "-i",
        "-e",
        `OPENMAPX_EXTENSION_DEADLINE_AT=${deadline}`,
        id,
        "node",
        "--max-old-space-size=192",
        "--import",
        "tsx/esm",
        "/app/apps/api/dist/extension-host.js",
      ],
      {
        ...options,
        cancelSignal,
        env: services.composeEnvironment(),
        extendEnv: false,
        input,
        maxBuffer: HOST_EXTENSION_RESPONSE_BYTES,
        stderr: "ignore",
        reject: false,
      },
    );
    if (
      cancelSignal.aborted ||
      result.exitCode !== 0 ||
      typeof result.stdout !== "string" ||
      Buffer.byteLength(result.stdout) > HOST_EXTENSION_RESPONSE_BYTES
    )
      throw new Error();
    response = hostExtensionResponseSchema.parse(JSON.parse(result.stdout));
    if (
      response.outcome !== "refused" &&
      response.outcome !== (request.action === "preview" ? "preview" : "queued")
    )
      throw new Error();
  } catch {
    recordFailure();
    // The request may already have committed. Never retry a lost response.
    throw new HostExtensionError(request.action === "preview" ? REFUSALS.unavailable : UNKNOWN);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  if (response.outcome === "refused") {
    recordFailure(response.reason);
    if (request.action === "purge" && response.reason === "already-installed")
      throw new HostExtensionError(
        "This extension is still installed. To remove it and delete its data, use openmapx ext remove <id> --remove-data.",
      );
    if (request.action === "preview" && response.reason === "review")
      throw new HostExtensionError(
        "The host refused this extension. Check its source and compatibility.",
      );
    throw new HostExtensionError(REFUSALS[response.reason]);
  }
  return response;
}
export async function previewHostExtension(target: AdminExtensionPreviewRequest) {
  const result = await send({ action: "preview", target });
  if (result.outcome !== "preview") throw new HostExtensionError(REFUSALS.unavailable);
  return result.preview;
}
async function enqueue(request: Exclude<HostExtensionRequest, { action: "preview" }>) {
  const result = await send(request);
  if (result.outcome !== "queued") throw new HostExtensionError(UNKNOWN);
  const { jobId } = result;
  try {
    appendControlAudit(repoPaths().infraDir, {
      action: `extension.${request.action}`,
      phase: "queued",
      jobId,
    });
  } catch {
    log.warn(
      "The job was accepted but its id could not be written to the host control audit. Keep the job id below.",
    );
  }
  return { jobId };
}
export function installHostExtension(target: AdminExtensionInstallRequest) {
  return enqueue({ action: "install", target });
}
export function updateHostExtension(
  target: Extract<HostExtensionRequest, { action: "update" }>["target"],
) {
  return enqueue({ action: "update", target });
}

export function changeHostExtension(
  request: Extract<HostExtensionRequest, { action: "enable" | "disable" | "remove" | "purge" }>,
) {
  return enqueue(request);
}
