/**
 * `update check`, `update apply` and `system converge`: drive the
 * administrator's own update and converge jobs through the API, as the admin
 * panel does. No host mutation or new principal; the update job takes the
 * pre-update backup itself.
 */
import { createHash } from "node:crypto";
import {
  ADMIN_SYSTEM_UPDATE_CONFIRMATION,
  adminActivityJobDetailSchema,
  adminActivityJobsResponseSchema,
  adminPlatformConfigurationSchema,
  adminServiceAcceptedSchema,
  adminSystemStatusSchema,
  adminSystemUpdateInputSchema,
  HOST_MUTATING_JOB_TYPES,
  publicSessionSchema,
} from "@openmapx/core/api-contracts";
import type { AdminJobType } from "@openmapx/core/jobs";
import {
  completeTrustedConfigurationApply,
  parseTrustedConfigurationApplyOutcome,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import z from "zod/v4";
import { type AdminSessionOptions, adminSessionRequest } from "./admin-session";
import {
  type SystemUpdateReceipt,
  SystemUpdateReceiptStore,
  type UpdateStep,
} from "./system-update-receipt";

class HttpFailure extends Error {
  constructor(readonly status: number) {
    super(`Administrative API returned HTTP ${status}`);
  }
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const releaseFields = adminSystemStatusSchema.shape.release.shape;
const incompatibleEntry = releaseFields.availableIncompatibleExtensions.unwrap().element;
/**
 * The admin status fields this CLI reads, validated as the API declares
 * them; other fields are ignored, so an API of a later release can add some.
 */
const systemStatusReadSchema = z.looseObject({
  release: z.looseObject({
    currentReleaseId: releaseFields.currentReleaseId,
    availableReleaseId: releaseFields.availableReleaseId,
    availableDigest: releaseFields.availableDigest,
    refusal: z.looseObject({ message: z.string().min(1).max(512) }).optional(),
    availableExtensionProtocols: z
      .looseObject(releaseFields.availableExtensionProtocols.unwrap().shape)
      .optional(),
    availableIncompatibleExtensions: z.array(z.looseObject(incompatibleEntry.shape)).optional(),
  }),
});
/** The configured release selection, so a resumed update notices that it changed. */
const selectionIdentity = (infraDir: string) =>
  createHash("sha256")
    .update(JSON.stringify(services.readAppliedReleaseSelection(infraDir)))
    .digest("hex");

interface AdminClientOptions extends AdminSessionOptions {
  timeoutMs?: number;
  pollMs?: number;
}

/** The administrator's session against the API, bounded by one deadline. */
function adminClient(options: AdminClientOptions) {
  const { origin, headers: session } = adminSessionRequest(options);
  const deadline = Date.now() + Math.min(options.timeoutMs ?? 60 * 60_000, 60 * 60_000);
  const poll = Math.max(1, Math.min(options.pollMs ?? 2000, 5000));
  const available = () => {
    if (Date.now() >= deadline)
      throw Error(
        "Update observation timed out; resume with the same receipt to inspect the original operation",
      );
  };
  const pause = async () => {
    available();
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(poll, Math.max(1, deadline - Date.now()))),
    );
    available();
  };
  async function request(
    path: string,
    method = "GET",
    body?: unknown,
    key?: string,
  ): Promise<unknown> {
    available();
    const response = await fetch(`${origin}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - Date.now()))),
      headers: {
        ...session,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(key ? { "idempotency-key": key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpFailure(response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error("Administrative API response unavailable");
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 1024 * 1024) throw Error("Administrative API response limit exceeded");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  }
  const transient = (error: unknown) =>
    !(error instanceof HttpFailure) || error.status === 429 || error.status >= 500;
  async function get<T>(path: string, schema: { parse(value: unknown): T }): Promise<T> {
    for (;;) {
      let data: unknown;
      try {
        data = await request(path);
      } catch (error) {
        if (!transient(error)) throw error;
        await pause();
        continue;
      }
      return schema.parse(data);
    }
  }
  async function administrator() {
    const actor = await get("/api/me", publicSessionSchema);
    if (actor.user.role !== "admin" || Date.parse(actor.session.expiresAt) < Date.now() + 120000)
      throw Error("A full administrator session with at least two minutes remaining is required");
    return actor;
  }
  /** `next` names what the administrator inspects Activity before, when the job fails. */
  async function observe(
    id: string,
    type: AdminJobType,
    actorId: string,
    next = "starting another update",
  ) {
    for (;;) {
      const job = await get(
        `/api/admin/jobs/${encodeURIComponent(id)}?source=application`,
        adminActivityJobDetailSchema,
      );
      if (
        job.source !== "application" ||
        job.id !== id ||
        job.type !== type ||
        job.createdBy !== actorId
      )
        throw Error("Administrative job identity changed");
      if (job.status === "succeeded") return job;
      if (job.status === "failed" || job.status === "cancelled") {
        const reason = (job as { error?: unknown }).error;
        throw Error(
          `Original administrative job failed${typeof reason === "string" && reason ? `: ${reason}` : ""}; inspect Activity before ${next}`,
        );
      }
      await pause();
    }
  }
  return { origin, request, get, pause, administrator, observe };
}

export interface UpdateCheckOptions extends AdminClientOptions {
  print?: (line: string) => void;
}

/**
 * Runs the admin panel's update check and prints the release it found, with
 * the `update apply` command for it.
 */
export async function runUpdateCheck(options: UpdateCheckOptions): Promise<{ jobId: string }> {
  const print = options.print ?? ((line: string) => console.log(line));
  const client = adminClient(options);
  const actor = await client.administrator();
  const accepted = adminServiceAcceptedSchema.parse(
    await client.request("/api/admin/system/updates/check", "POST", {}),
  );
  await client.observe(accepted.jobId, "system.update", actor.user.id);
  const { release } = await client.get("/api/admin/system", systemStatusReadSchema);
  if (!release.availableReleaseId || !release.availableDigest) {
    print("The check found no release.");
    return { jobId: accepted.jobId };
  }
  print(`Checked release: ${release.availableReleaseId}`);
  print(`Manifest digest: ${release.availableDigest}`);
  if (release.currentReleaseId) print(`Running release: ${release.currentReleaseId}`);
  if (release.refusal) print(`This release cannot be applied: ${release.refusal.message}`);
  else
    print(
      `Apply it: openmapx update apply --release-id ${release.availableReleaseId} --digest ${release.availableDigest} --session-file <file> --receipt <new private path>`,
    );
  return { jobId: accepted.jobId };
}

export interface UpdateApplyOptions extends AdminClientOptions {
  infraDir: string;
  receipt: string;
  releaseId: string;
  manifestDigest: string;
  resume?: boolean;
  createBackup?: boolean;
  /** Where information for the administrator goes; standard output by default. */
  print?: (line: string) => void;
}
const EXTENSION_COMPATIBILITY_UNKNOWN =
  "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.";

/**
 * Sends the exact checked release to the admin panel's update job, which
 * downloads it, takes the pre-update backup unless declined, and applies it,
 * then observes that job. The receipt keeps the one request, so `--resume`
 * replays it with the same key and observes the same job.
 */
export async function runUpdateApply(options: UpdateApplyOptions): Promise<{ jobId: string }> {
  const client = adminClient(options);
  const { origin, request, get } = client;
  const store = new SystemUpdateReceiptStore(options.receipt);
  const actor = await client.administrator();
  const selection = services.readAppliedReleaseSelection(options.infraDir);
  if (selection.kind === "local") throw new services.ReleaseChannelDisabledError();
  const identity = {
    origin,
    actorId: actor.user.id,
    release: { releaseId: options.releaseId, manifestDigest: options.manifestDigest },
    configuredSelector: selection.selector,
    configurationIdentity: selectionIdentity(options.infraDir),
    createBackup: options.createBackup !== false,
  };
  let receipt: SystemUpdateReceipt;
  if (options.resume) {
    receipt = store.read();
    for (const key of [
      "origin",
      "actorId",
      "release",
      "configuredSelector",
      "configurationIdentity",
      "createBackup",
    ] as const)
      if (!equal(receipt[key], identity[key]))
        throw Error(
          "Receipt actor, origin, release, configured selection or backup choice changed; do not reuse it",
        );
  } else {
    services.readCheckedConfigurationRelease(
      options.infraDir,
      identity.release,
      services.readAppliedReleaseSelection(options.infraDir),
    );
    receipt = await store.create(identity);
  }
  async function guard() {
    services.readCheckedConfigurationRelease(
      options.infraDir,
      identity.release,
      services.readAppliedReleaseSelection(options.infraDir),
    );
    if (selectionIdentity(options.infraDir) !== identity.configurationIdentity)
      throw Error("Configured release selection changed");
    const configuration = await get(
      "/api/admin/platform/configuration",
      adminPlatformConfigurationSchema,
    );
    if (configuration.pending.length)
      throw Error("A platform configuration job is pending; inspect Activity");
    const active = await get(
      "/api/admin/jobs?status=active&limit=200&offset=0",
      adminActivityJobsResponseSchema,
    );
    if (
      active.total > active.jobs.length ||
      active.jobs.some((job) => (HOST_MUTATING_JOB_TYPES as readonly string[]).includes(job.type))
    )
      throw Error("Another host maintenance job is active; inspect Activity");
  }
  async function post<T>(
    step: UpdateStep,
    path: string,
    schema: { parse(value: unknown): T },
  ): Promise<T> {
    for (;;) {
      receipt = store.read();
      const saved = receipt.steps[step];
      if (saved.response !== undefined) return schema.parse(saved.response);
      if (saved.finalStatus !== undefined) throw new HttpFailure(saved.finalStatus);
      if (saved.body === null) throw Error("Request was not retained before sending");
      let data: unknown;
      try {
        data = await request(path, "POST", saved.body, saved.key);
      } catch (error) {
        if (error instanceof HttpFailure && error.status === 401)
          throw Error(
            "Administrator session expired; refresh the session file and --resume with the same receipt",
          );
        if (
          error instanceof HttpFailure &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          await store.change((value) => {
            if (value.steps[step].response === undefined)
              value.steps[step].finalStatus = error.status;
          });
          throw error;
        }
        await client.pause();
        continue;
      }
      // A successful response which cannot be decoded is an unknown POST outcome.
      // Preserve its original key/body for an explicit resume, never make a new intent.
      const parsed = schema.parse(data);
      await store.change((value) => {
        if (value.steps[step].response !== undefined && !equal(value.steps[step].response, parsed))
          throw Error("Original request returned a different identity");
        value.steps[step].response = z.json().parse(parsed);
        delete value.steps[step].finalStatus;
      });
      return parsed;
    }
  }
  /**
   * What the checked release cannot run among the installed extensions. It
   * informs and never stops the update; without an answer, or for another
   * release than the one checked last, compatibility is unknown.
   */
  async function printExtensionCompatibility() {
    const print = options.print ?? ((line: string) => console.log(line));
    let release: z.infer<typeof systemStatusReadSchema>["release"] | undefined;
    try {
      const response = await request("/api/admin/system");
      release = systemStatusReadSchema.parse(response).release;
    } catch {
      release = undefined;
    }
    const known =
      release?.availableReleaseId === options.releaseId &&
      release.availableDigest === options.manifestDigest
        ? release
        : undefined;
    if (!known?.availableExtensionProtocols) {
      print(EXTENSION_COMPATIBILITY_UNKNOWN);
      return;
    }
    const incompatible = known.availableIncompatibleExtensions ?? [];
    if (incompatible.length === 0) return;
    const names = [...new Set(incompatible.map((entry) => entry.extensionId ?? entry.id))];
    print(
      `After this update, OpenMapX will disable ${names.length === 1 ? "1 extension" : `${names.length} extensions`} that this release cannot run: ${names.join(", ")}. Update or remove them first, or continue and update them once compatible versions exist.`,
    );
    for (const entry of incompatible)
      print(
        `${entry.extensionId ?? entry.id} ${entry.kind} ${entry.id} needs ${entry.reason} ${entry.required}`,
      );
  }
  const body = adminSystemUpdateInputSchema.parse({
    confirmation: ADMIN_SYSTEM_UPDATE_CONFIRMATION,
    createBackup: receipt.createBackup,
    releaseId: identity.release.releaseId,
    expectedDigest: identity.release.manifestDigest,
  });
  if (receipt.steps.update.body === null) await guard();
  await store.freeze("update", body);
  if (store.read().steps.update.response === undefined) await printExtensionCompatibility();
  const accepted = await post(
    "update",
    "/api/admin/system/updates/apply",
    adminServiceAcceptedSchema,
  );
  const job = await client.observe(accepted.jobId, "system.update", identity.actorId);
  if (!updateCommitted(job.result))
    throw Error("Configuration outcome requires inspection; update is not confirmed complete");
  return { jobId: job.id };
}

export interface SystemConvergeOptions extends AdminClientOptions {
  /** Where information for the administrator goes; standard output by default. */
  print?: (line: string) => void;
}

/** A service the converge did not recreate, and why; a reason this release does not know is shown as sent. */
const convergeNoteSchema = z.object({
  id: z.string().max(128),
  reason: z.string().max(64),
});
const convergeNotesSchema = z
  .array(z.unknown())
  .max(256)
  .catch([])
  .transform((notes) =>
    notes.flatMap((note) => {
      const parsed = convergeNoteSchema.safeParse(note);
      return parsed.success ? [parsed.data] : [];
    }),
  );
/** What a converge job's result says, read tolerantly: a field this release does not know is left out. */
const convergeResultSchema = z.object({
  converged: z.array(z.string().max(128)).max(256).catch([]),
  deferred: convergeNotesSchema.optional(),
  leftAlone: convergeNotesSchema.optional(),
  links: z.enum(["unchanged", "applied", "failed", "unknown"]).optional().catch(undefined),
});
type ConvergeNote = z.infer<typeof convergeNoteSchema>;
const KNOWN_CONVERGE_REASONS: readonly string[] = [
  "no-container",
  "stopped",
  "paused",
  "state-unknown",
  "not-running",
  "unread",
  "coordinator",
] satisfies services.ConvergeNoteReason[];
const noteLine = (note: ConvergeNote) =>
  `${note.id}: ${
    KNOWN_CONVERGE_REASONS.includes(note.reason)
      ? services.convergeNoteText(note.reason as services.ConvergeNoteReason)
      : note.reason
  }`;

/**
 * Starts the admin panel's converge job, which recreates the services whose
 * container drifted from the current configuration and applies the data
 * links the last update still owed, then observes it and prints what it did,
 * what it left for a later converge, and what it left alone.
 */
export async function runSystemConverge(options: SystemConvergeOptions): Promise<{
  jobId: string;
  converged: string[];
  deferred: ConvergeNote[];
  leftAlone: ConvergeNote[];
  links?: "unchanged" | "applied" | "failed" | "unknown";
}> {
  const print = options.print ?? ((line: string) => console.log(line));
  const client = adminClient(options);
  const actor = await client.administrator();
  const accepted = adminServiceAcceptedSchema.parse(
    await client.request("/api/admin/system/converge", "POST", {}),
  );
  const job = await client.observe(
    accepted.jobId,
    "system.converge",
    actor.user.id,
    "converging again",
  );
  const parsed = convergeResultSchema.safeParse(job.result);
  const { converged, links } = parsed.success ? parsed.data : { converged: [], links: undefined };
  const deferred = (parsed.success && parsed.data.deferred) || [];
  const leftAlone = (parsed.success && parsed.data.leftAlone) || [];
  print(
    converged.length
      ? `Recreated the drifted services: ${converged.join(", ")}`
      : deferred.length || leftAlone.length
        ? "No drifted service was recreated."
        : "No service had drifted; nothing was recreated.",
  );
  for (const note of deferred) print(`Deferred, ${noteLine(note)}`);
  if (deferred.length) print("Run `openmapx system converge` again to recreate it.");
  for (const note of leftAlone) print(`Left alone, ${noteLine(note)}`);
  if (links === "applied") print("Applied the data links the last update still owed.");
  else if (links === "unchanged") print("The data links the last update owed needed no change.");
  else if (links === "unknown")
    print("Whether the last update's data links are applied could not be read; see the job log.");
  return { jobId: job.id, converged, deferred, leftAlone, ...(links ? { links } : {}) };
}

/**
 * Whether a succeeded update job committed the release: its update outcome,
 * or, for a job that recorded no update, a complete configuration outcome.
 */
function updateCommitted(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const { outcome, configuration } = result as { outcome?: unknown; configuration?: unknown };
  if (outcome !== undefined) return outcome === "committed";
  try {
    return completeTrustedConfigurationApply(parseTrustedConfigurationApplyOutcome(configuration));
  } catch {
    return false;
  }
}
