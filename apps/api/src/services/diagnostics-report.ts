import {
  buildDiagnosticsReport,
  type DiagnosticsReport,
  type DiagnosticsUpdateSummary,
  REPORT_API_LOG_ENTRIES,
  REPORT_FAILED_JOBS,
  REPORT_SERVICE_LOG_LINES,
  type ReportInput,
  type Section,
  servicesNeedingLogs,
} from "@openmapx/core/diagnostics";
import type { OpsOperation } from "@openmapx/core/ops";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { db } from "../db";
import { adminJob, appLog, dataManagerJob } from "../db/schema";
import { isSafeModeActive } from "../safe-mode";
import { mailConfigured } from "../utils/email";
import { readCachedServicesInspect, readCachedServicesStats } from "./agent-read-cache";
import { listAttention } from "./attention";
import { readBackupSummary } from "./backup-status";
import { installedExtensionStates } from "./extension-admin-state";
import { listInstalledExtensions } from "./extension-store";
import type { JobContext } from "./job-runner";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";
import { getServiceRegistry } from "./service-registry";
import { readStorageStatus } from "./storage-status";
import { type ApiUpdateSummary, readUpdateSummary } from "./update-summary";

export const REPORT_SECTION_DEADLINE_MS = 30_000;
export const REPORT_CHECKS_DEADLINE_MS = 5 * 60_000;

type SectionName = Exclude<
  keyof ReportInput,
  "collectedBy" | "generatedAt" | "context" | "serviceLogs" | "apiLogs" | "omitted"
>;
export type DiagnosticsSources = {
  [K in SectionName]: (signal: AbortSignal) => Promise<ReportInput[K]>;
} & {
  serviceLog: (id: string, signal: AbortSignal) => Promise<string[]>;
  apiLogs: (signal: AbortSignal) => Promise<ReportInput["apiLogs"]>;
};

function defaultSources(ctx: JobContext): DiagnosticsSources {
  const inspect = <K extends "system.inspect" | "service.logs" | "system.diagnostics">(
    operation: Extract<OpsOperation, { kind: K }>,
    signal: AbortSignal,
    identity = "current",
  ) =>
    executeAndWait(
      createApiOpsClient(),
      operation,
      createDurableOpsKey(
        `diagnostics.${(operation as OpsOperation).kind}`,
        `${ctx.jobId}:${identity}`,
      ),
      { signal },
    );
  return {
    instance: async (signal) => {
      const [inspection, configured] = await Promise.all([
        inspect({ kind: "system.inspect" }, signal),
        mailConfigured(),
      ]);
      const domain = process.env.DOMAIN?.trim();
      return {
        releaseId: inspection.release.currentReleaseId ?? null,
        version: inspection.release.currentVersion ?? null,
        selector: inspection.release.configuredSelector ?? null,
        images: inspection.services.flatMap((service) =>
          service.pinnedImage
            ? [
                {
                  component: service.serviceId,
                  image: service.pinnedImage,
                  running: service.containerState === "running",
                },
              ]
            : [],
        ),
        safeMode: isSafeModeActive(),
        domainConfigured: Boolean(domain && domain.toLowerCase() !== "localhost"),
        mailConfigured: configured,
      };
    },
    host: async () => {
      const stats = await readCachedServicesStats();
      return stats ? stats.host : { unavailable: "statistics unavailable" };
    },
    // The shared reads the services pages use; statistics are optional.
    services: async () => {
      const [read, stats] = await Promise.all([
        readCachedServicesInspect(),
        readCachedServicesStats(),
      ]);
      if (!read.ok) return { unavailable: `agent ${read.failure}` };
      return getServiceRegistry()
        .list()
        .map((service) => {
          const observed = read.result.services.find(
            (row) => row.serviceId === service.manifest.id,
          );
          const sample = stats?.services.find((row) => row.serviceId === service.manifest.id);
          return {
            id: service.manifest.id,
            enabled: service.enabled,
            builtIn: service.isBuiltIn,
            state: observed?.state ?? "stopped",
            health: observed?.health ?? null,
            restartCount: observed?.restartCount ?? null,
            startedAt: observed?.startedAt ?? null,
            drift: observed?.drift ?? null,
            cpuPercent: sample?.cpuPercent ?? null,
            memoryBytes: sample?.memoryBytes ?? null,
            memoryLimitBytes: sample?.memoryLimitBytes ?? null,
          };
        });
    },
    // Not a managed job operation: the section deadline ends the wait, and an
    // agent run that outlives it leaves nothing for the job to settle.
    checks: async (signal) => (await inspect({ kind: "system.diagnostics" }, signal)).checks,
    storage: () => readStorageStatus(),
    attention: async () =>
      (await listAttention()).map((item) => ({
        key: item.key,
        severity: item.severity,
        source: item.source,
        title: item.title,
        raisedAt: item.raisedAt,
        acknowledged: item.acknowledgedAt !== null,
      })),
    jobs: async () => {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60_000);
      const rows = await unionAll(
        db
          .select({
            type: sql<string>`${adminJob.type}`.as("type"),
            error: adminJob.error,
            createdAt: adminJob.createdAt,
            finishedAt: adminJob.finishedAt,
            observation: sql<string | null>`${adminJob.result}->'observation'->>'reason'`.as(
              "observation",
            ),
          })
          .from(adminJob)
          .where(and(eq(adminJob.status, "failed"), gte(adminJob.finishedAt, since))),
        db
          .select({
            type: dataManagerJob.kind,
            error: sql<string | null>`NULL`,
            createdAt: dataManagerJob.admittedAt,
            finishedAt: dataManagerJob.finishedAt,
            observation: sql<string | null>`NULL`,
          })
          .from(dataManagerJob)
          .where(and(eq(dataManagerJob.status, "failed"), gte(dataManagerJob.finishedAt, since))),
      )
        .orderBy(sql`finished_at DESC`)
        .limit(REPORT_FAILED_JOBS);
      return {
        failed: rows.map((row) => ({
          type: row.type,
          error: row.error,
          createdAt: row.createdAt.toISOString(),
          finishedAt: row.finishedAt?.toISOString() ?? null,
          ...(row.observation === null ? {} : { observation: row.observation }),
        })),
      };
    },
    extensions: async () => {
      const installed = await listInstalledExtensions();
      const states = await installedExtensionStates(installed);
      return installed.map((extension) => ({
        id: extension.id,
        version: extension.installedVersion,
        sourceTrust: extension.sourceTrust,
        enabled: extension.enabled,
        disabledReason: states.get(extension.id)?.disabledReason ?? null,
      }));
    },
    update: async () =>
      (await readUpdateSummary()) satisfies ApiUpdateSummary satisfies DiagnosticsUpdateSummary,
    backups: () => readBackupSummary(),
    serviceLog: async (id, signal) =>
      (
        await inspect(
          { kind: "service.logs", serviceId: id, tail: REPORT_SERVICE_LOG_LINES },
          signal,
          id,
        )
      ).lines,
    apiLogs: async () => {
      const rows = await db
        .select({
          time: appLog.createdAt,
          level: appLog.level,
          source: appLog.source,
          message: appLog.message,
        })
        .from(appLog)
        .where(
          and(
            gte(appLog.createdAt, new Date(Date.now() - 24 * 60 * 60_000)),
            inArray(appLog.level, ["warn", "error", "fatal"]),
          ),
        )
        .orderBy(desc(appLog.createdAt), desc(appLog.id))
        .limit(REPORT_API_LOG_ENTRIES);
      return rows.reverse().map((row) => ({ ...row, time: row.time.toISOString() }));
    },
  };
}

/** Failures carry only a controlled class, never dependency messages or custom error names. */
function errorClass(error: unknown): string {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
}

async function gather<T>(
  source: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  deadline: number,
): Promise<Section<T>> {
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return source(signal);
      }),
      new Promise<Section<T>>((resolve) => {
        onAbort = () => resolve({ unavailable: "aborted" });
        parent.addEventListener("abort", onAbort, { once: true });
        if (parent.aborted) onAbort();
        timer = setTimeout(() => {
          resolve({ unavailable: "timed out" });
          controller.abort();
        }, deadline);
      }),
    ]);
  } catch (error) {
    return { unavailable: errorClass(error) };
  } finally {
    clearTimeout(timer);
    if (onAbort) parent.removeEventListener("abort", onAbort);
  }
}

/**
 * The UTF-8 size of the report in the form the download serves: PostgreSQL's
 * jsonb text, which spaces and orders keys differently from `JSON.stringify`.
 */
export async function storedReportBytes(report: DiagnosticsReport): Promise<number> {
  const [row] = await db.execute<{ bytes: number }>(
    sql`SELECT octet_length((${JSON.stringify(report)}::jsonb)::text)::integer AS bytes`,
  );
  if (!row || !Number.isSafeInteger(Number(row.bytes))) throw new Error("Report size unavailable");
  return Number(row.bytes);
}

export async function collectDiagnosticsReport(
  ctx: JobContext,
  overrides: Partial<DiagnosticsSources> = {},
): Promise<DiagnosticsReport> {
  const sources = { ...defaultSources(ctx), ...overrides };
  const read = <K extends SectionName>(key: K) =>
    gather<ReportInput[K]>(
      sources[key] as (signal: AbortSignal) => Promise<ReportInput[K]>,
      ctx.signal,
      key === "checks" ? REPORT_CHECKS_DEADLINE_MS : REPORT_SECTION_DEADLINE_MS,
    );
  const [
    instance,
    host,
    services,
    checks,
    storage,
    attention,
    jobs,
    extensions,
    update,
    backups,
    apiLogs,
  ] = await Promise.all([
    read("instance"),
    read("host"),
    read("services"),
    read("checks"),
    read("storage"),
    read("attention"),
    read("jobs"),
    read("extensions"),
    read("update"),
    read("backups"),
    gather(sources.apiLogs, ctx.signal, REPORT_SECTION_DEADLINE_MS),
  ]);
  const omitted: string[] = [];
  const tails = await Promise.all(
    servicesNeedingLogs(
      services,
      checks,
      Array.isArray(attention) ? attention.map((item) => item.key) : [],
    ).map(async (id) => {
      const tail = await gather(
        (signal) => sources.serviceLog(id, signal),
        ctx.signal,
        REPORT_SECTION_DEADLINE_MS,
      );
      if (!Array.isArray(tail)) {
        omitted.push(`logs.services.${id}: unavailable (${tail.unavailable})`);
        return null;
      }
      return [id, tail] as const;
    }),
  );
  if (!Array.isArray(apiLogs)) omitted.push(`logs.api: unavailable (${apiLogs.unavailable})`);
  return buildDiagnosticsReport({
    collectedBy: "api",
    generatedAt: new Date().toISOString(),
    context: { domain: process.env.DOMAIN, instanceDir: process.env.OPENMAPX_INSTANCE_DIR },
    instance,
    host,
    services,
    checks,
    storage,
    attention,
    jobs,
    extensions,
    update,
    backups,
    serviceLogs: Object.fromEntries(tails.filter((entry) => entry !== null)),
    apiLogs: Array.isArray(apiLogs) ? apiLogs : [],
    omitted,
  });
}
