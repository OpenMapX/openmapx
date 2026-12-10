/**
 * `openmapx system diagnostics`: has the API collect the support report as
 * the administrator's session, waits for the job and downloads the report
 * through the audited route. The job's detail carries only the report's
 * summary; the report itself travels once, in the download.
 */
import { existsSync } from "node:fs";
import { adminJobEvidenceSchema, adminServiceAcceptedSchema } from "@openmapx/core/api-contracts";
import { type DiagnosticsReport, diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import z from "zod/v4";
import { type AdminSessionOptions, adminSessionRequest } from "./admin-session";
import { writeReportFile } from "./offline-diagnostics";

const JOB_TYPE = "system.diagnostics.collect";
const POLL_MS = 2000;
const TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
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
  if (!reader) throw new Error("Administrative API response unavailable");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum)
        throw new ReadLimitExceeded("Administrative API response limit exceeded");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

/**
 * Collects the report through the API and writes it to `out`, readable by
 * this user only. Refuses an existing `out` before starting the job, and
 * writes nothing when the job fails or the report cannot be read.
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
  const timedOut = () =>
    new Error("The diagnostics job did not finish within 10 minutes; find it in Activity");

  async function request(
    path: string,
    init: { method?: string; body?: unknown; accept?: string },
  ): Promise<Response> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    const response = await fetch(`${origin}${path}`, {
      method: init.method ?? "GET",
      // The session cookie is meant for this exact origin only.
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remaining))),
      headers: {
        ...session,
        accept: init.accept ?? "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpFailure(response.status);
    }
    return response;
  }
  const json = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const body = await readBody(await request(path, init), JSON_RESPONSE_MAX_BYTES);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
  };
  const transient = (error: unknown) =>
    !(error instanceof HttpFailure) || error.status === 429 || error.status >= 500;
  const pause = async () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  };

  const accepted = adminServiceAcceptedSchema.parse(
    await json("/api/admin/system/diagnostics", { method: "POST", body: { report: true } }),
  );
  const jobId = accepted.jobId;

  let summary: z.output<typeof reportSummarySchema>;
  for (;;) {
    let job: z.output<typeof jobReadSchema>;
    try {
      job = jobReadSchema.parse(
        await json(`/api/admin/jobs/${encodeURIComponent(jobId)}?source=application`),
      );
    } catch (error) {
      if (Date.now() >= deadline) throw timedOut();
      if (!transient(error)) throw error;
      await pause();
      continue;
    }
    if (job.id !== jobId || job.type !== JOB_TYPE || job.source !== "application")
      throw new Error("Administrative job identity changed");
    if (job.status === "succeeded") {
      const parsed = z.looseObject({ reportSummary: reportSummarySchema }).safeParse(job.result);
      if (!parsed.success)
        throw new Error("The diagnostics job finished without a report; find it in Activity");
      summary = parsed.data.reportSummary;
      break;
    }
    if (job.status === "failed" || job.status === "cancelled")
      throw new Error(
        `The diagnostics job ${job.status === "failed" ? "failed" : "was cancelled"}${job.error ? `: ${job.error}` : ""}`,
      );
    await pause();
  }

  let report: DiagnosticsReport;
  try {
    const response = await request(
      `/api/admin/system/diagnostics/${encodeURIComponent(jobId)}/report`,
      {},
    );
    // The download serves the stored bytes the summary measured.
    const body = await readBody(response, Math.min(summary.bytes, REPORT_DOWNLOAD_MAX_BYTES));
    report = diagnosticsReportSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
    );
  } catch (error) {
    if (error instanceof HttpFailure) throw error;
    throw new Error(UNREADABLE_REPORT);
  }
  writeReportFile(options.out, report);
  return { jobId, path: options.out };
}
