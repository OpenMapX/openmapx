/**
 * `openmapx system diagnostics`: has the API collect the support report as
 * the administrator's session, waits for the job and downloads the report
 * through the audited route. The job's detail carries only the report's
 * summary; the report itself travels once, in the download.
 */
import { existsSync } from "node:fs";
import { adminJobEvidenceSchema, adminServiceAcceptedSchema } from "@openmapx/core/api-contracts";
import { diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import z from "zod/v4";
import { type AdminSessionOptions, adminSessionRequest } from "./admin-session";
import { writePrivateFile } from "./offline-diagnostics";

const JOB_TYPE = "system.diagnostics.collect";
const POLL_MS = 2000;
const TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60_000;
/** Polls in a row that cannot reach the API before the CLI stops waiting. */
const UNREACHABLE_POLLS = 5;
const JSON_RESPONSE_MAX_BYTES = 1024 * 1024;
/** jsonb text spaces its JSON wider than the builder measures it; no report comes near this. */
const REPORT_DOWNLOAD_MAX_BYTES = 16 * 1024 * 1024;
const UNREADABLE_REPORT = "The API returned a report this CLI cannot read";

/** The job fields this CLI reads; others are ignored, so a later API can add some. */
const jobReadSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  source: z.string(),
  status: z.string(),
  error: z.string().nullable().optional(),
  result: z.unknown().optional(),
});
const reportSummarySchema = adminJobEvidenceSchema.shape.reportSummary.unwrap();

class HttpFailure extends Error {
  constructor(readonly status: number) {
    super(
      status === 409
        ? "A diagnostics job is already active; wait for it in Activity"
        : `Administrative API returned HTTP ${status}`,
    );
  }
}

/** The request or its response body did not get through: network, TLS or a timeout. */
class Unreachable extends Error {}

class ReadLimitExceeded extends Error {}

export interface OnlineDiagnosticsOptions extends AdminSessionOptions {
  out: string;
  /** Replaces the global fetch, for tests. */
  fetch?: typeof globalThis.fetch;
  pollMs?: number;
  timeoutMs?: number;
}

/** `./openmapx-diagnostics-<UTC time>.json`, the name the API gives its download. */
export function defaultReportPath(now: Date = new Date()): string {
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `./openmapx-diagnostics-${timestamp}.json`;
}

async function readBody(response: Response, maximum: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Unreachable("Administrative API response unavailable");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new Unreachable("Administrative API response interrupted");
      }
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maximum)
        throw new ReadLimitExceeded("Administrative API response limit exceeded");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

const decode = (body: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(body);

/**
 * Collects the report through the API and writes it to `out`, readable by
 * this user only, as the bytes the API stored. Refuses an existing `out`
 * before starting the job, and writes nothing when the job fails or the
 * report cannot be read.
 */
export async function runOnlineDiagnostics(
  options: OnlineDiagnosticsOptions,
): Promise<{ jobId: string; path: string }> {
  if (existsSync(options.out))
    throw new Error(`${options.out} already exists; choose another --out`);
  const { origin, headers: session } = adminSessionRequest(options);
  const fetch = options.fetch ?? globalThis.fetch;
  const deadline = Date.now() + Math.min(options.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS);
  const pollMs = Math.max(1, Math.min(options.pollMs ?? POLL_MS, POLL_MS));
  const unreachable = (during: string) =>
    new Error(
      `The administrative API at ${origin} could not be reached${during}; run openmapx system diagnostics --offline to build the report on this host`,
    );

  async function request(
    path: string,
    init: { method?: string; body?: unknown },
    until: number,
  ): Promise<Response> {
    const remaining = until - Date.now();
    if (remaining <= 0) throw new Unreachable("Deadline passed");
    let response: Response;
    try {
      response = await fetch(`${origin}${path}`, {
        method: init.method ?? "GET",
        // The session cookie is meant for this exact origin only.
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remaining))),
        headers: {
          ...session,
          accept: "application/json",
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch {
      throw new Unreachable("Administrative API unreachable");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpFailure(response.status);
    }
    return response;
  }
  const json = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const body = await readBody(await request(path, init, deadline), JSON_RESPONSE_MAX_BYTES);
    return JSON.parse(decode(body)) as unknown;
  };

  let accepted: z.output<typeof adminServiceAcceptedSchema>;
  try {
    accepted = adminServiceAcceptedSchema.parse(
      await json("/api/admin/system/diagnostics", { method: "POST", body: { report: true } }),
    );
  } catch (error) {
    if (error instanceof HttpFailure) throw error;
    if (error instanceof Unreachable) throw unreachable("");
    throw new Error("The API answered the diagnostics request in a form this CLI cannot read");
  }
  const jobId = accepted.jobId;
  const timedOut = (last: Error | null) =>
    new Error(
      `Diagnostics job ${jobId} did not finish within 10 minutes${last ? ` (the last poll failed: ${last.message})` : ""}; find it in Activity`,
    );

  let summary: z.output<typeof reportSummarySchema>;
  let lastFailure: Error | null = null;
  let unreachablePolls = 0;
  for (;;) {
    if (Date.now() >= deadline) throw timedOut(lastFailure);
    let job: z.output<typeof jobReadSchema> | null = null;
    try {
      const value = await json(`/api/admin/jobs/${encodeURIComponent(jobId)}?source=application`);
      const parsed = jobReadSchema.safeParse(value);
      if (!parsed.success)
        throw new Error(`The API returned diagnostics job ${jobId} in a form this CLI cannot read`);
      job = parsed.data;
      lastFailure = null;
      unreachablePolls = 0;
    } catch (error) {
      if (error instanceof Unreachable) {
        unreachablePolls += 1;
        if (unreachablePolls >= UNREACHABLE_POLLS)
          throw unreachable(` while waiting for diagnostics job ${jobId}`);
        lastFailure = error;
      } else if (error instanceof HttpFailure && (error.status === 429 || error.status >= 500)) {
        lastFailure = error;
      } else if (error instanceof SyntaxError || error instanceof TypeError) {
        throw new Error(`The API returned diagnostics job ${jobId} in a form this CLI cannot read`);
      } else {
        throw error;
      }
    }
    if (job) {
      if (job.id !== jobId || job.type !== JOB_TYPE || job.source !== "application")
        throw new Error("Administrative job identity changed");
      if (job.status === "succeeded") {
        const parsed = z.looseObject({ reportSummary: reportSummarySchema }).safeParse(job.result);
        if (!parsed.success)
          throw new Error(
            `Diagnostics job ${jobId} finished without a report; find it in Activity`,
          );
        summary = parsed.data.reportSummary;
        break;
      }
      if (job.status === "failed" || job.status === "cancelled")
        throw new Error(
          `Diagnostics job ${jobId} ${job.status === "failed" ? "failed" : "was cancelled"}${job.error ? `: ${job.error}` : ""}`,
        );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut(lastFailure);
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }

  // The download has its own deadline, so a job that ends late still delivers.
  let body: Buffer;
  try {
    const response = await request(
      `/api/admin/system/diagnostics/${encodeURIComponent(jobId)}/report`,
      {},
      Date.now() + DOWNLOAD_TIMEOUT_MS,
    );
    // The download serves the stored jsonb text the summary measured, byte for byte.
    body = await readBody(response, Math.min(summary.bytes, REPORT_DOWNLOAD_MAX_BYTES));
    if (body.length !== summary.bytes) throw new Error(UNREADABLE_REPORT);
    diagnosticsReportSchema.parse(JSON.parse(decode(body)));
  } catch (error) {
    if (error instanceof HttpFailure) throw error;
    if (error instanceof Unreachable)
      throw unreachable(` while downloading the report of diagnostics job ${jobId}`);
    throw new Error(UNREADABLE_REPORT);
  }
  // Written as stored: fields a later release added stay in the file.
  writePrivateFile(options.out, body);
  return { jobId, path: options.out };
}
