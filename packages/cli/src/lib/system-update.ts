/** Drives the existing real-admin producer. No host mutation or new principal. */
import { createHash } from "node:crypto";
import {
  adminActivityJobDetailSchema,
  adminActivityJobsResponseSchema,
  adminPlatformApplyInputSchema,
  adminPlatformConfigurationSchema,
  adminPlatformPreviewInputSchema,
  adminPlatformPreviewRetainedSchema,
  adminServiceAcceptedSchema,
  adminSystemStatusSchema,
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
/** The configured release selection, so a resumed update notices that it changed. */
const selectionIdentity = (infraDir: string) =>
  createHash("sha256")
    .update(JSON.stringify(services.readAppliedReleaseSelection(infraDir)))
    .digest("hex");
/** A release update replaces exactly the pinned services; compared sorted, like the preview's IDs. */
const targets = [...services.RELEASE_PINNED_SERVICE_IDS].sort();
export interface SystemUpdateOptions extends AdminSessionOptions {
  infraDir: string;
  receipt: string;
  releaseId: string;
  manifestDigest: string;
  resume?: boolean;
  createBackup?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  /** Where information for the administrator goes; standard output by default. */
  print?: (line: string) => void;
}
const EXTENSION_COMPATIBILITY_UNKNOWN =
  "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.";
export async function runSystemUpdate(options: SystemUpdateOptions): Promise<{ jobId: string }> {
  const { origin, headers: session } = adminSessionRequest(options);
  const store = new SystemUpdateReceiptStore(options.receipt);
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
  const actor = await get("/api/me", publicSessionSchema);
  if (actor.user.role !== "admin" || Date.parse(actor.session.expiresAt) < Date.now() + 120000)
    throw Error("A full administrator session with at least two minutes remaining is required");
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
  if (!receipt.createBackup && receipt.steps.backup.body !== null)
    throw Error("Receipt contains a backup request; preserve the original backup choice");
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
    return configuration;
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
        await pause();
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
  async function observe(id: string, type: AdminJobType) {
    for (;;) {
      const job = await get(
        `/api/admin/jobs/${encodeURIComponent(id)}?source=application`,
        adminActivityJobDetailSchema,
      );
      if (
        job.source !== "application" ||
        job.id !== id ||
        job.type !== type ||
        job.createdBy !== identity.actorId
      )
        throw Error("Administrative job identity changed");
      if (job.status === "succeeded") return job;
      if (job.status === "failed" || job.status === "cancelled")
        throw Error(
          "Original administrative job failed; inspect Activity before starting another update",
        );
      await pause();
    }
  }
  /**
   * What the checked release cannot run among the installed extensions. It
   * informs and never stops the update; without an answer, or for another
   * release than the one checked last, compatibility is unknown.
   */
  async function printExtensionCompatibility() {
    const print = options.print ?? ((line: string) => console.log(line));
    let release: z.infer<typeof adminSystemStatusSchema>["release"] | undefined;
    try {
      const response = await request("/api/admin/system");
      release = adminSystemStatusSchema.parse(response).release;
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
      `After this update, OpenMapX will disable ${names.length === 1 ? "1 extension" : `${names.length} extensions`} that this release cannot run: ${names.join(", ")}. Update or remove them first, or continue and re-enable them once compatible versions exist.`,
    );
    for (const entry of incompatible)
      print(
        `${entry.extensionId ?? entry.id} ${entry.kind} ${entry.id} needs ${entry.reason} ${entry.required}`,
      );
  }
  if (receipt.createBackup) {
    if (receipt.steps.backup.body === null) await guard();
    await store.freeze("backup", { name: receipt.backupName });
    const backup = await post("backup", "/api/admin/services/backups", adminServiceAcceptedSchema);
    const backupJob = await observe(backup.jobId, "backup.operation.run");
    if (
      !backupJob.result ||
      typeof backupJob.result !== "object" ||
      Array.isArray(backupJob.result) ||
      backupJob.result.backupId !== receipt.backupName
    )
      throw Error("Backup completion did not identify the requested backup");
  }
  receipt = store.read();
  if (receipt.steps.preview.body === null) {
    const baseline = await guard();
    await store.change((value) => {
      value.baseline = baseline;
    });
    await store.freeze(
      "preview",
      adminPlatformPreviewInputSchema.parse({
        expectedCurrentRevisionId: baseline.expectedCurrentRevisionId,
        changes: { version: 1 },
        release: identity.release,
      }),
    );
  }
  receipt = store.read();
  if (!receipt.baseline) throw Error("Preview baseline unavailable");
  await store.freeze(
    "preview",
    adminPlatformPreviewInputSchema.parse({
      expectedCurrentRevisionId: receipt.baseline.expectedCurrentRevisionId,
      changes: { version: 1 },
      release: identity.release,
    }),
  );
  await printExtensionCompatibility();
  const reviewed = await post(
    "preview",
    "/api/admin/platform/configuration/preview",
    adminPlatformPreviewRetainedSchema,
  );
  receipt = store.read();
  const preview = reviewed.preview,
    baseline = receipt.baseline;
  if (
    !baseline ||
    preview.actorId !== identity.actorId ||
    preview.expectedCurrentRevisionId !== baseline.expectedCurrentRevisionId ||
    !equal(preview.configuration, baseline.configuration) ||
    !equal(preview.values, baseline.values) ||
    !equal(preview.sources, baseline.sources) ||
    preview.values.releaseSelector !== identity.configuredSelector ||
    preview.oldOrigin !== origin ||
    preview.newOrigin !== origin ||
    !equal(preview.release, identity.release) ||
    preview.reconcileServiceIds !== undefined ||
    !equal([...preview.affectedServiceIds].sort(), targets) ||
    Object.values(preview.requiredConfirmation).some(Boolean)
  )
    throw Error(
      "Reviewed update would change more than the exact checked release; apply was not sent",
    );
  if (receipt.steps.apply.body === null) {
    if (Date.parse(reviewed.expiresAt) < Date.now() + 30000)
      throw Error("Preview expired or too close to expiry; use a new receipt");
    const fresh = await guard();
    if (!equal(fresh, baseline))
      throw Error("Platform configuration changed after preview; apply was not sent");
    await store.freeze(
      "apply",
      adminPlatformApplyInputSchema.parse({
        expectedCurrentRevisionId: preview.expectedCurrentRevisionId,
        previewFingerprint: preview.previewFingerprint,
        confirmations: preview.requiredConfirmation,
      }),
    );
  }
  await store.freeze(
    "apply",
    adminPlatformApplyInputSchema.parse({
      expectedCurrentRevisionId: preview.expectedCurrentRevisionId,
      previewFingerprint: preview.previewFingerprint,
      confirmations: preview.requiredConfirmation,
    }),
  );
  const applied = await post(
    "apply",
    "/api/admin/platform/configuration/apply",
    adminServiceAcceptedSchema,
  );
  const job = await observe(applied.jobId, "platform.apply");
  if (
    !job.result ||
    typeof job.result !== "object" ||
    Array.isArray(job.result) ||
    !completeTrustedConfigurationApply(
      parseTrustedConfigurationApplyOutcome(job.result.configuration),
    )
  )
    throw Error("Configuration outcome requires inspection; update is not confirmed complete");
  return { jobId: job.id };
}
