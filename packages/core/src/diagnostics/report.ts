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
 * object, and a reader drops the ones it does not know. Removing a field,
 * changing its meaning, adding a value to an enum (`collectedBy`, a check
 * `status`, a storage `level` or filesystem id) or raising a bound (a
 * `.max()`) raises `formatVersion`: an older reader refuses such a document.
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
  /** Failed jobs of the last 30 days, newest first; the first `REPORT_FAILED_JOBS` are kept. */
  jobs: Section<{ failed: DiagnosticsFailedJob[] }>;
  extensions: Section<DiagnosticsExtension[]>;
  update: Section<DiagnosticsUpdateSummary>;
  backups: Section<DiagnosticsBackupSummary>;
  /**
   * Raw tails of the services `servicesNeedingLogs` names, oldest first, at
   * most `REPORT_SERVICE_LOG_LINES` each; the newest lines are kept.
   */
  serviceLogs: Record<string, string[]>;
  /**
   * API warnings and errors of the last 24 hours, oldest first; the newest
   * `REPORT_API_LOG_ENTRIES` are kept.
   */
  apiLogs: DiagnosticsApiLogEntry[];
  /** Acquisition failures, filtered and bounded with the report's own omissions. */
  omitted?: string[];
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

function copyAndParse<S extends z.ZodType>(
  schema: S,
  copy: () => unknown,
): { ok: true; value: z.output<S> } | { ok: false } {
  try {
    const parsed = schema.safeParse(copy());
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function finiteOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null;
}

const IMAGE_DIGEST = /^sha256:[\da-f]{64}$/;
/** Registries whose host names say nothing about the operator. */
const PUBLIC_REGISTRIES = new Set([
  "docker.io",
  "index.docker.io",
  "registry-1.docker.io",
  "ghcr.io",
  "quay.io",
  "registry.k8s.io",
  "gcr.io",
  "mcr.microsoft.com",
  "public.ecr.aws",
  "registry.gitlab.com",
]);

const SECTION_NAMES = [
  "instance",
  "host",
  "services",
  "checks",
  "storage",
  "attention",
  "jobs",
  "extensions",
  "update",
  "backups",
] as const;
type SectionName = (typeof SECTION_NAMES)[number];

/**
 * Builds the report from what the caller collected.
 *
 * - Every free text passes the diagnostics filter and then has its links
 *   removed. Identifiers (service, extension and check ids, attention keys)
 *   pass the personal-data scrub, and their parts after the first `:` lose
 *   links. An image keeps its registry host only when the registry is public,
 *   and keeps a `sha256` digest.
 * - An entry of a list section that cannot be copied or fails validation is
 *   left out; any other section that cannot be copied or fails validation
 *   becomes unavailable. Non-finite measurements become null.
 * - When the document exceeds `DIAGNOSTICS_REPORT_MAX_BYTES` in UTF-8 bytes
 *   of its JSON, the service logs are halved, keeping the newest lines, then
 *   the API log; when no log line is left, the largest other section is
 *   replaced by `{ unavailable: "too large" }` until it fits.
 */
export function buildDiagnosticsReport(input: ReportInput): DiagnosticsReport {
  const { context } = input;
  const omitted: string[] = (input.omitted ?? []).map((note) =>
    withoutLinks(filterText(note, context)),
  );

  const freeText = (value: string) => withoutLinks(filterText(value, context));
  const text = (value: string, max = MAX_SHORT_TEXT) => clip(freeText(value), max);
  const nullableText = (value: string | null, max = MAX_SHORT_TEXT) =>
    value === null ? null : text(value, max);
  const identifier = (value: string) =>
    clip(scrubPersonalData(safeProcessDiagnostic(value), context), MAX_SHORT_TEXT);
  const key = (value: string) => {
    const scrubbed = identifier(value);
    const colon = scrubbed.indexOf(":");
    if (colon < 0) return scrubbed;
    const subjects = scrubbed
      .slice(colon + 1)
      .split(":")
      .map((part) => removeLinks(part));
    return [scrubbed.slice(0, colon), ...subjects].join(":");
  };
  const image = (value: string) => {
    const at = value.lastIndexOf("@");
    const digest = at < 0 ? "" : value.slice(at + 1);
    const hasDigest = IMAGE_DIGEST.test(digest);
    const name = hasDigest ? value.slice(0, at) : value;
    const slash = name.indexOf("/");
    const first = slash < 0 ? "" : name.slice(0, slash);
    const isRegistry = /[.:]/.test(first) || first.toLowerCase() === "localhost";
    const registry = !isRegistry
      ? ""
      : PUBLIC_REGISTRIES.has(first.toLowerCase())
        ? `${first.toLowerCase()}/`
        : "<registry>/";
    const path = identifier(isRegistry ? name.slice(slash + 1) : name);
    return `${registry}${path}${hasDigest ? `@${digest}` : ""}`;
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
    const copied = copyAndParse(schema, () => copy(value as T));
    return copied.ok ? copied.value : unavailable(name, "invalid section");
  }
  /** Copies each entry on its own; one that throws or fails validation is left out. */
  function entries<T, S extends z.ZodType>(
    name: string,
    list: readonly T[],
    max: number,
    schema: S,
    copy: (entry: T) => z.input<S>,
  ): z.output<S>[] {
    if (!Array.isArray(list)) throw new TypeError("Expected a list");
    const kept: z.output<S>[] = [];
    let invalid = 0;
    for (const entry of bounded(name, list, max, "first")) {
      const copied = copyAndParse(schema, () => copy(entry));
      if (copied.ok) kept.push(copied.value);
      else invalid += 1;
    }
    if (invalid > 0) omitted.push(`${name}: ${invalid} invalid entries left out`);
    return kept;
  }

  const instance = copySection("instance", input.instance, instanceSchema, (value) => ({
    releaseId: nullableText(value.releaseId),
    version: nullableText(value.version),
    selector: nullableText(value.selector),
    images: entries(
      "instance.images",
      value.images,
      MAX_IMAGES,
      instanceSchema.shape.images.element,
      (entry) => ({
        component: text(entry.component),
        image: image(entry.image),
        running: entry.running,
      }),
    ),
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
      entries("services", value, MAX_SERVICES, serviceSchema, (entry) => ({
        id: identifier(entry.id),
        enabled: entry.enabled,
        builtIn: entry.builtIn,
        state: text(entry.state),
        health: nullableText(entry.health),
        restartCount: finiteOrNull(entry.restartCount),
        startedAt: nullableText(entry.startedAt),
        drift: nullableText(entry.drift),
        cpuPercent: finiteOrNull(entry.cpuPercent),
        memoryBytes: finiteOrNull(entry.memoryBytes),
        memoryLimitBytes: finiteOrNull(entry.memoryLimitBytes),
      })),
  );
  const checks = copySection(
    "checks",
    input.checks,
    z.array(checkSchema).max(DIAGNOSTIC_CHECKS_MAX),
    (value) =>
      entries("checks", value, DIAGNOSTIC_CHECKS_MAX, checkSchema, (entry) => ({
        id: key(entry.id),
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
      entries("attention", value, MAX_ATTENTION_ITEMS, attentionItemSchema, (entry) => ({
        key: key(entry.key),
        severity: text(entry.severity),
        source: text(entry.source),
        title: text(entry.title, MAX_TITLE),
        raisedAt: text(entry.raisedAt),
        acknowledged: entry.acknowledged,
      })),
  );
  const jobs = copySection("jobs", input.jobs, jobsSchema, (value) => ({
    failed: entries("jobs.failed", value.failed, REPORT_FAILED_JOBS, failedJobSchema, (entry) => ({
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
      entries("extensions", value, MAX_EXTENSIONS, extensionSchema, (entry) => ({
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
    newestInstanceBytes: finiteOrNull(value.newestInstanceBytes),
    schedule: nullableText(value.schedule),
  }));

  const serviceLogs: Record<string, string[]> = {};
  for (const [rawId, rawLines] of Object.entries(input.serviceLogs)) {
    const id = identifier(rawId);
    if (id === "") continue;
    const tail = bounded(`logs.services.${id}`, rawLines, REPORT_SERVICE_LOG_LINES, "last");
    const { lines, dropped } = filterServiceLogLines(rawId, tail, context);
    if (dropped > 0) {
      const unit = dropped === 1 ? "line" : "lines";
      omitted.push(`logs.services.${id}: ${dropped} ${unit} dropped by the filter`);
    }
    serviceLogs[id] = lines.map(removeLinks);
  }

  const apiLogs: DiagnosticsApiLogEntry[] = [];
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
    const unit = droppedApiEntries === 1 ? "entry" : "entries";
    omitted.push(`logs.api: ${droppedApiEntries} ${unit} dropped by the filter`);
  }

  return trimDiagnosticsReport(
    diagnosticsReportSchema.parse({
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
      omitted: limitOmitted(omitted),
    }),
    DIAGNOSTICS_REPORT_MAX_BYTES,
  );
}

/** Apply the same trimming order when the stored encoding needs extra space. */
export function trimDiagnosticsReport(
  input: DiagnosticsReport,
  maxBytes: number,
): DiagnosticsReport {
  if (bytes(input) <= maxBytes) return input;
  let { services: serviceLogs, api: apiLogs } = input.logs;
  const sections: Record<SectionName, unknown> = { ...input };
  const fullServiceCounts = new Map<string, number>();
  let fullApiCount = apiLogs.length;
  // A second pass for the stored encoding replaces the compact pass's notes.
  const omitted = input.omitted.filter((note) => {
    const previous =
      /^logs\.(?:services\.(.+)|api): shortened from (\d+) to \d+ (?:lines|entries) to fit 2 MiB$/.exec(
        note,
      );
    if (!previous) return true;
    const [, id, count] = previous;
    if (id === undefined) fullApiCount = Math.max(fullApiCount, Number(count));
    else fullServiceCounts.set(id, Number(count));
    return false;
  });

  // All nonempty service logs shrink together. Once shortened, any missing
  // notes are already included in the overflow count.
  if (!fullServiceCounts.size) {
    for (const [id, lines] of Object.entries(serviceLogs)) fullServiceCounts.set(id, lines.length);
  }
  const tooLarge: string[] = [];

  for (;;) {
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
      const largest = SECTION_NAMES.filter((name) => !isUnavailable(sections[name]))
        .map((name) => ({ name, size: bytes(sections[name]) }))
        .sort((a, b) => b.size - a.size)[0];
      if (!largest) {
        throw new Error("The diagnostics report exceeds its size limit without its sections");
      }
      sections[largest.name] = { unavailable: "too large" };
      tooLarge.push(largest.name);
    }
    const notes: string[] = [];
    for (const [id, lines] of Object.entries(serviceLogs)) {
      const full = fullServiceCounts.get(id) ?? lines.length;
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
    notes.push(...tooLarge.map((name) => `${name}: unavailable (too large)`), ...omitted);
    const report = diagnosticsReportSchema.parse({
      ...sections,
      logs: { services: serviceLogs, api: apiLogs },
      omitted: limitOmitted(notes),
    });
    if (bytes(report) <= maxBytes) return report;
  }
}

/** `removeLinks` per line, so a multi-line text keeps its line breaks. */
function withoutLinks(text: string): string {
  return text.split("\n").map(removeLinks).join("\n");
}

function limitOmitted(notes: readonly string[]): string[] {
  const clipped = notes.map((note) => clip(note, MAX_OMITTED_LENGTH));
  if (clipped.length <= MAX_OMITTED) return clipped;
  const previous = /^omitted: (\d+) more entries left out$/.exec(clipped.at(-1) ?? "");
  const hidden = clipped.length - MAX_OMITTED + (previous ? Number(previous[1]) : 1);
  return [...clipped.slice(0, MAX_OMITTED - 1), `omitted: ${hidden} more entries left out`];
}
