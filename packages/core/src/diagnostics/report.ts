import { Buffer } from "node:buffer";
import z from "zod/v4";
import {
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  DIAGNOSTIC_CHECKS_MAX,
  type DiagnosticCheck,
  diagnosticCheckSchema,
} from "../ops/contract";
import type { UpdateSummary } from "../services/release-updates";
import {
  FILESYSTEM_IDS,
  type StorageStatus,
  storageStatusSchema,
  type Unavailable,
  unavailableSchema,
} from "../storage/storage-schema";
import { filterServiceLogLines, filterText } from "./log-filter";
import {
  type PersonalDataContext,
  removeLinks,
  safeProcessDiagnostic,
  scrubPersonalData,
} from "./scrub";

export const DIAGNOSTICS_REPORT_FORMAT = "openmapx-diagnostics";
export const DIAGNOSTICS_REPORT_MAX_BYTES = 2 * 1024 * 1024;
export const REPORT_SERVICE_LOG_LINES = 200;
export const REPORT_API_LOG_ENTRIES = 500;
export const REPORT_FAILED_JOBS = 50;

const MAX_IMAGES = 64;
const MAX_SERVICES = 256;
const MAX_ATTENTION_ITEMS = 500;
const MAX_EXTENSIONS = 256;
const MAX_OMITTED = 200;
const MAX_OMITTED_LENGTH = 300;
const MAX_UNAVAILABLE_LENGTH = 64;
const MAX_SHORT_TEXT = 256;
const MAX_TITLE = 500;
const MAX_ERROR = 2000;

/*
 * The report is read tolerantly: a later release may add fields to any
 * object, and a reader drops the ones it does not know. Removing a field or
 * changing its meaning raises `formatVersion`.
 */
const unavailableReadSchema = z.object(unavailableSchema.shape);

function section<T extends z.ZodType>(schema: T) {
  return z.union([unavailableReadSchema, schema]);
}

const instanceSchema = z.object({
  releaseId: z.string().nullable(),
  version: z.string().nullable(),
  selector: z.string().nullable(),
  images: z
    .array(z.object({ component: z.string(), image: z.string(), running: z.boolean() }))
    .max(MAX_IMAGES),
  safeMode: z.boolean(),
  domainConfigured: z.boolean(),
  mailConfigured: z.boolean(),
});

const hostSchema = z.object({
  cpus: z.number(),
  memoryBytes: z.number(),
  dockerVersion: z.string(),
});

const serviceSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  builtIn: z.boolean(),
  state: z.string(),
  health: z.string().nullable(),
  restartCount: z.number().nullable(),
  startedAt: z.string().nullable(),
  drift: z.string().nullable(),
  cpuPercent: z.number().nullable(),
  memoryBytes: z.number().nullable(),
  memoryLimitBytes: z.number().nullable(),
});

const checkSchema = z.object(diagnosticCheckSchema.shape);

const storageSchema = z.object({
  ...storageStatusSchema.shape,
  filesystems: z
    .array(z.object(storageStatusSchema.shape.filesystems.element.shape))
    .max(FILESYSTEM_IDS.length),
});

const attentionItemSchema = z.object({
  key: z.string(),
  severity: z.string(),
  source: z.string(),
  title: z.string(),
  raisedAt: z.string(),
  acknowledged: z.boolean(),
});

const failedJobSchema = z.object({
  type: z.string(),
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  observation: z.string().optional(),
});

const jobsSchema = z.object({ failed: z.array(failedJobSchema).max(REPORT_FAILED_JOBS) });

const extensionSchema = z.object({
  id: z.string(),
  version: z.string(),
  sourceTrust: z.string(),
  enabled: z.boolean(),
  disabledReason: z.string().nullable(),
});

/**
 * The update summary as the API reads it. `outcome` values are strings, so a
 * reader accepts one a later release adds and treats it as unknown.
 */
export const updateSummarySchema = z.object({
  lastCheck: z
    .object({
      at: z.string(),
      outcome: z.string(),
      selector: z.string(),
      releaseId: z.string().nullable(),
      lastSuccessAt: z.string().nullable(),
      error: z.string().nullable(),
    })
    .nullable(),
  lastUpdate: z
    .object({
      updateId: z.string(),
      fromRelease: z.string(),
      toRelease: z.string(),
      outcome: z.string().nullable(),
      phase: z.string().nullable(),
      at: z.string(),
    })
    .nullable(),
  lastCheckUnreadable: z.literal(true).optional(),
  lastUpdateUnreadable: z.literal(true).optional(),
});

/** The backups summary, with the fields of the API's `BackupSummary`. */
export const backupSummarySchema = z.object({
  lastSucceededAt: z.string().nullable(),
  lastFailedAt: z.string().nullable(),
  count: z.number(),
  totalBytes: z.number(),
  newestInstanceBytes: z.number().nullable(),
  schedule: z.string().nullable(),
});

const apiLogEntrySchema = z.object({
  time: z.string(),
  level: z.string(),
  source: z.string(),
  message: z.string(),
});

/**
 * A support report. Built by allow-list: every field is named here, and
 * `buildDiagnosticsReport` copies only these. Never in it: the domain, URLs,
 * `.env` values, settings, secret names, job payloads, user ids, emails, IP
 * addresses, audit entries, configuration values, the update helper's
 * progress file, backups, the recovery kit and keys.
 */
export const diagnosticsReportSchema = z.object({
  format: z.literal(DIAGNOSTICS_REPORT_FORMAT),
  formatVersion: z.literal(1),
  generatedAt: z.string(),
  collectedBy: z.enum(["api", "host-cli"]),
  instance: section(instanceSchema),
  host: section(hostSchema),
  services: section(z.array(serviceSchema).max(MAX_SERVICES)),
  checks: section(z.array(checkSchema).max(DIAGNOSTIC_CHECKS_MAX)),
  storage: section(storageSchema),
  attention: section(z.array(attentionItemSchema).max(MAX_ATTENTION_ITEMS)),
  jobs: section(jobsSchema),
  extensions: section(z.array(extensionSchema).max(MAX_EXTENSIONS)),
  update: section(updateSummarySchema),
  backups: section(backupSummarySchema),
  logs: z.object({
    services: z.record(z.string(), z.array(z.string())),
    api: z.array(apiLogEntrySchema).max(REPORT_API_LOG_ENTRIES),
  }),
  omitted: z.array(z.string().max(MAX_OMITTED_LENGTH)).max(MAX_OMITTED),
});

export type DiagnosticsReport = z.output<typeof diagnosticsReportSchema>;
export type DiagnosticsInstance = z.output<typeof instanceSchema>;
export type DiagnosticsHost = z.output<typeof hostSchema>;
export type DiagnosticsService = z.output<typeof serviceSchema>;
export type DiagnosticsAttentionItem = z.output<typeof attentionItemSchema>;
export type DiagnosticsFailedJob = z.output<typeof failedJobSchema>;
export type DiagnosticsExtension = z.output<typeof extensionSchema>;
export type DiagnosticsApiLogEntry = z.output<typeof apiLogEntrySchema>;
export type DiagnosticsUpdateSummary = UpdateSummary & {
  lastCheckUnreadable?: true;
  lastUpdateUnreadable?: true;
};
/** The API's `BackupSummary`; core cannot import the API. */
export interface DiagnosticsBackupSummary {
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  count: number;
  totalBytes: number;
  newestInstanceBytes: number | null;
  schedule: string | null;
}

export type Section<T> = T | Unavailable;

export interface ReportInput {
  collectedBy: "api" | "host-cli";
  generatedAt: string;
  context: PersonalDataContext;
  instance: Section<DiagnosticsInstance>;
  host: Section<DiagnosticsHost>;
  services: Section<DiagnosticsService[]>;
  checks: Section<DiagnosticCheck[]>;
  storage: Section<StorageStatus>;
  attention: Section<DiagnosticsAttentionItem[]>;
  jobs: Section<{ failed: DiagnosticsFailedJob[] }>;
  extensions: Section<DiagnosticsExtension[]>;
  update: Section<DiagnosticsUpdateSummary>;
  backups: Section<DiagnosticsBackupSummary>;
  /** Raw tails, oldest first, at most `REPORT_SERVICE_LOG_LINES` each. */
  serviceLogs: Record<string, string[]>;
  /** Oldest first. */
  apiLogs: DiagnosticsApiLogEntry[];
}

function isUnavailable(value: unknown): value is Unavailable {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { unavailable?: unknown }).unavailable === "string"
  );
}

/**
 * The services whose recent log lines belong in the report: unhealthy,
 * restarting, enabled but not running, crash-looping by an open
 * `service-crash-loop:<id>` item, or failing a `service.*:<id>` check.
 */
export function servicesNeedingLogs(
  services: DiagnosticsReport["services"],
  checks: DiagnosticsReport["checks"],
  openKeys: readonly string[],
): string[] {
  const ids = new Set<string>();
  if (!isUnavailable(services)) {
    for (const service of services) {
      if (
        service.health === "unhealthy" ||
        service.state === "restarting" ||
        (service.enabled && service.state !== "running")
      ) {
        ids.add(service.id);
      }
    }
  }
  for (const key of openKeys) {
    if (key.startsWith("service-crash-loop:")) ids.add(key.slice("service-crash-loop:".length));
  }
  if (!isUnavailable(checks)) {
    for (const check of checks) {
      const match = /^service\.[a-z0-9.-]+:(.+)$/.exec(check.id);
      if (check.status === "fail" && match?.[1]) ids.add(match[1]);
    }
  }
  ids.delete("");
  return [...ids];
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

const IMAGE_DIGEST = /^sha256:[\da-f]{64}$/;

/**
 * Builds the report from what the caller collected. Every free text passes
 * the diagnostics filter and then has its links removed; identifiers that
 * may embed a host pass the
 * personal-data scrub. A section that fails validation becomes unavailable.
 * When the document exceeds `DIAGNOSTICS_REPORT_MAX_BYTES`, the service logs
 * are halved, keeping the newest lines, then the API log, until it fits.
 */
export function buildDiagnosticsReport(input: ReportInput): DiagnosticsReport {
  const { context } = input;
  const omitted: string[] = [];

  const freeText = (value: string) => withoutLinks(filterText(value, context));
  const text = (value: string, max = MAX_SHORT_TEXT) => clip(freeText(value), max);
  const nullableText = (value: string | null, max = MAX_SHORT_TEXT) =>
    value === null ? null : text(value, max);
  const identifier = (value: string) =>
    clip(scrubPersonalData(safeProcessDiagnostic(value), context), MAX_SHORT_TEXT);
  const image = (value: string) => {
    const at = value.lastIndexOf("@");
    const digest = at < 0 ? "" : value.slice(at + 1);
    return IMAGE_DIGEST.test(digest)
      ? `${identifier(value.slice(0, at))}@${digest}`
      : identifier(value);
  };
  function bounded<T>(name: string, list: readonly T[], max: number, keep: "first" | "last") {
    if (list.length <= max) return list;
    omitted.push(`${name}: ${list.length - max} entries left out beyond ${max}`);
    return keep === "first" ? list.slice(0, max) : list.slice(list.length - max);
  }
  function unavailable(name: string, reason: string): Unavailable {
    const filtered = clip(freeText(reason).trim(), MAX_UNAVAILABLE_LENGTH) || "filtered";
    omitted.push(`${name}: unavailable (${filtered})`);
    return { unavailable: filtered };
  }
  function copySection<T, S extends z.ZodType>(
    name: string,
    value: Section<T>,
    schema: S,
    copy: (available: T) => z.input<S>,
  ): z.output<S> | Unavailable {
    if (isUnavailable(value)) return unavailable(name, value.unavailable);
    const parsed = schema.safeParse(copy(value as T));
    return parsed.success ? parsed.data : unavailable(name, "invalid section");
  }

  const instance = copySection("instance", input.instance, instanceSchema, (value) => ({
    releaseId: nullableText(value.releaseId),
    version: nullableText(value.version),
    selector: nullableText(value.selector),
    images: bounded("instance.images", value.images, MAX_IMAGES, "first").map((entry) => ({
      component: text(entry.component),
      image: image(entry.image),
      running: entry.running,
    })),
    safeMode: value.safeMode,
    domainConfigured: value.domainConfigured,
    mailConfigured: value.mailConfigured,
  }));
  const host = copySection("host", input.host, hostSchema, (value) => ({
    cpus: value.cpus,
    memoryBytes: value.memoryBytes,
    dockerVersion: text(value.dockerVersion),
  }));
  const services = copySection(
    "services",
    input.services,
    z.array(serviceSchema).max(MAX_SERVICES),
    (value) =>
      bounded("services", value, MAX_SERVICES, "first").map((entry) => ({
        id: identifier(entry.id),
        enabled: entry.enabled,
        builtIn: entry.builtIn,
        state: text(entry.state),
        health: nullableText(entry.health),
        restartCount: entry.restartCount,
        startedAt: nullableText(entry.startedAt),
        drift: nullableText(entry.drift),
        cpuPercent: entry.cpuPercent,
        memoryBytes: entry.memoryBytes,
        memoryLimitBytes: entry.memoryLimitBytes,
      })),
  );
  const checks = copySection(
    "checks",
    input.checks,
    z.array(checkSchema).max(DIAGNOSTIC_CHECKS_MAX),
    (value) =>
      bounded("checks", value, DIAGNOSTIC_CHECKS_MAX, "first").map((entry) => ({
        id: entry.id,
        ...(entry.service === undefined ? {} : { service: entry.service }),
        status: entry.status,
        message: text(entry.message, DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH),
      })),
  );
  const storage = copySection("storage", input.storage, storageSchema, (value) => ({
    measuredAt: value.measuredAt,
    filesystems: value.filesystems.map((entry) => ({
      id: entry.id,
      totalBytes: entry.totalBytes,
      freeBytes: entry.freeBytes,
      totalInodes: entry.totalInodes,
      freeInodes: entry.freeInodes,
      sharedWith: [...entry.sharedWith],
      level: entry.level,
    })),
  }));
  const attention = copySection(
    "attention",
    input.attention,
    z.array(attentionItemSchema).max(MAX_ATTENTION_ITEMS),
    (value) =>
      bounded("attention", value, MAX_ATTENTION_ITEMS, "first").map((entry) => ({
        key: identifier(entry.key),
        severity: text(entry.severity),
        source: text(entry.source),
        title: text(entry.title, MAX_TITLE),
        raisedAt: text(entry.raisedAt),
        acknowledged: entry.acknowledged,
      })),
  );
  const jobs = copySection("jobs", input.jobs, jobsSchema, (value) => ({
    failed: bounded("jobs.failed", value.failed, REPORT_FAILED_JOBS, "first").map((entry) => ({
      type: text(entry.type),
      error: nullableText(entry.error, MAX_ERROR),
      createdAt: text(entry.createdAt),
      finishedAt: nullableText(entry.finishedAt),
      ...(entry.observation === undefined
        ? {}
        : { observation: text(entry.observation, MAX_TITLE) }),
    })),
  }));
  const extensions = copySection(
    "extensions",
    input.extensions,
    z.array(extensionSchema).max(MAX_EXTENSIONS),
    (value) =>
      bounded("extensions", value, MAX_EXTENSIONS, "first").map((entry) => ({
        id: identifier(entry.id),
        version: text(entry.version),
        sourceTrust: text(entry.sourceTrust),
        enabled: entry.enabled,
        disabledReason: nullableText(entry.disabledReason),
      })),
  );
  const update = copySection("update", input.update, updateSummarySchema, (value) => ({
    lastCheck:
      value.lastCheck === null
        ? null
        : {
            at: text(value.lastCheck.at),
            outcome: text(value.lastCheck.outcome),
            selector: text(value.lastCheck.selector),
            releaseId: nullableText(value.lastCheck.releaseId),
            lastSuccessAt: nullableText(value.lastCheck.lastSuccessAt),
            error: nullableText(value.lastCheck.error, MAX_ERROR),
          },
    lastUpdate:
      value.lastUpdate === null
        ? null
        : {
            updateId: text(value.lastUpdate.updateId),
            fromRelease: text(value.lastUpdate.fromRelease),
            toRelease: text(value.lastUpdate.toRelease),
            outcome: nullableText(value.lastUpdate.outcome),
            phase: nullableText(value.lastUpdate.phase),
            at: text(value.lastUpdate.at),
          },
    ...(value.lastCheckUnreadable === true ? { lastCheckUnreadable: true as const } : {}),
    ...(value.lastUpdateUnreadable === true ? { lastUpdateUnreadable: true as const } : {}),
  }));
  const backups = copySection("backups", input.backups, backupSummarySchema, (value) => ({
    lastSucceededAt: nullableText(value.lastSucceededAt),
    lastFailedAt: nullableText(value.lastFailedAt),
    count: value.count,
    totalBytes: value.totalBytes,
    newestInstanceBytes: value.newestInstanceBytes,
    schedule: nullableText(value.schedule),
  }));

  let serviceLogs: Record<string, string[]> = {};
  for (const [rawId, rawLines] of Object.entries(input.serviceLogs)) {
    const id = identifier(rawId);
    if (id === "") continue;
    const tail = bounded(`logs.services.${id}`, rawLines, REPORT_SERVICE_LOG_LINES, "last");
    const { lines, dropped } = filterServiceLogLines(rawId, tail, context);
    if (dropped > 0) omitted.push(`logs.services.${id}: ${dropped} lines dropped by the filter`);
    serviceLogs[id] = lines.map(removeLinks);
  }

  let apiLogs: DiagnosticsApiLogEntry[] = [];
  let droppedApiEntries = 0;
  for (const entry of bounded("logs.api", input.apiLogs, REPORT_API_LOG_ENTRIES, "last")) {
    const message = freeText(entry.message);
    if (message.trim() === "") {
      droppedApiEntries += 1;
      continue;
    }
    apiLogs.push({
      time: text(entry.time),
      level: text(entry.level),
      source: text(entry.source),
      message,
    });
  }
  if (droppedApiEntries > 0) {
    omitted.push(`logs.api: ${droppedApiEntries} entries dropped by the filter`);
  }

  const fullServiceCounts = Object.fromEntries(
    Object.entries(serviceLogs).map(([id, lines]) => [id, lines.length]),
  );
  const fullApiCount = apiLogs.length;

  for (;;) {
    const notes = [...omitted];
    for (const [id, lines] of Object.entries(serviceLogs)) {
      const full = fullServiceCounts[id] ?? lines.length;
      if (lines.length < full) {
        notes.push(
          `logs.services.${id}: shortened from ${full} to ${lines.length} lines to fit 2 MiB`,
        );
      }
    }
    if (apiLogs.length < fullApiCount) {
      notes.push(
        `logs.api: shortened from ${fullApiCount} to ${apiLogs.length} entries to fit 2 MiB`,
      );
    }
    const report = diagnosticsReportSchema.parse({
      format: DIAGNOSTICS_REPORT_FORMAT,
      formatVersion: 1,
      generatedAt: text(input.generatedAt),
      collectedBy: input.collectedBy,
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
      logs: { services: serviceLogs, api: apiLogs },
      omitted: limitOmitted(notes),
    });
    if (bytes(report) <= DIAGNOSTICS_REPORT_MAX_BYTES) return report;
    if (Object.values(serviceLogs).some((lines) => lines.length > 0)) {
      serviceLogs = Object.fromEntries(
        Object.entries(serviceLogs).map(([id, lines]) => [
          id,
          lines.slice(lines.length - Math.floor(lines.length / 2)),
        ]),
      );
    } else if (apiLogs.length > 0) {
      apiLogs = apiLogs.slice(apiLogs.length - Math.floor(apiLogs.length / 2));
    } else {
      throw new Error("The diagnostics report exceeds its size limit without log lines");
    }
  }
}

/** `removeLinks` per line, so a multi-line text keeps its line breaks. */
function withoutLinks(text: string): string {
  return text.split("\n").map(removeLinks).join("\n");
}

function limitOmitted(notes: readonly string[]): string[] {
  const clipped = notes.map((note) => clip(note, MAX_OMITTED_LENGTH));
  if (clipped.length <= MAX_OMITTED) return clipped;
  return [
    ...clipped.slice(0, MAX_OMITTED - 1),
    `omitted: ${clipped.length - MAX_OMITTED + 1} more entries left out`,
  ];
}
