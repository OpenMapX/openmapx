import { Writable } from "node:stream";
import { and, asc, count, desc, eq, gte, ilike, inArray, or, type SQL, sql } from "drizzle-orm";
import { db } from "../db/index";
import { appLog } from "../db/schema";
import { sanitizeLogMetadata, sanitizeLogString } from "../utils/safe-log-fields.js";

export interface AppLogEntry {
  id: number;
  level: string;
  source: string;
  message: string;
  time: number;
  metadata?: Record<string, unknown>;
}

const LEVEL_MAP: Record<number, string> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

const PERSIST_LEVELS = new Set(["warn", "error", "fatal"]);

const OMIT_KEYS = new Set([
  "level",
  "msg",
  "time",
  "name",
  "hostname",
  "pid",
  "reqId",
  "req",
  "res",
  "responseTime",
]);

const DEFAULT_PERSIST_BATCH_SIZE = 100;

export interface AppLoggerOptions {
  maxSize?: number;
  /** Most entries waiting to be written to `app_log`; later ones are counted and dropped. */
  maxPersistQueue?: number;
  /** Most entries written in a single batched database insert. */
  persistBatchSize?: number;
  persist?: (entry: AppLogEntry) => Promise<void>;
  persistBatch?: (entries: AppLogEntry[]) => Promise<void>;
}

export async function persistAppLogBatch(
  entries: AppLogEntry[],
  database: typeof db = db,
): Promise<void> {
  if (entries.length === 0) return;
  await database.insert(appLog).values(
    entries.map((entry) => ({
      level: entry.level,
      source: entry.source,
      message: entry.message,
      // Drizzle cannot take the sanitizer's objects, which have no prototype.
      metadata: entry.metadata ? { ...entry.metadata } : null,
    })),
  );
}

function sanitizeEntry(entry: AppLogEntry): AppLogEntry {
  return {
    id: entry.id,
    level: sanitizeLogString(entry.level),
    source: sanitizeLogString(entry.source),
    message: sanitizeLogString(entry.message),
    time: Number.isFinite(entry.time) ? entry.time : Date.now(),
    ...(entry.metadata === undefined ? {} : { metadata: sanitizeLogMetadata(entry.metadata) }),
  };
}

/**
 * Whether the server refused a value (SQLSTATE class 22 or 23), so it stored
 * none of the statement's rows. After other failures, such as a lost
 * connection, it may have stored them.
 */
function isRefusedValue(error: unknown): boolean {
  const { code } = ((error as Error | null)?.cause ?? error ?? {}) as { code?: unknown };
  return typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code);
}

export class AppLogger {
  private buffer: AppLogEntry[] = [];
  private readonly maxSize: number;
  private readonly persistAdapter: ((entry: AppLogEntry) => Promise<void>) | null;
  private readonly persistBatchAdapter: ((entries: AppLogEntry[]) => Promise<void>) | null;
  private readonly maxPersistQueue: number;
  private readonly persistBatchSize: number;
  private readonly persistQueue: AppLogEntry[] = [];
  private draining: Promise<void> | null = null;
  private droppedPersists = 0;
  private nextId = 1;

  constructor(options: AppLoggerOptions = {}) {
    this.maxSize = options.maxSize ?? 10_000;
    this.maxPersistQueue = Math.max(1, options.maxPersistQueue ?? 1_000);
    this.persistBatchSize = Math.max(1, options.persistBatchSize ?? DEFAULT_PERSIST_BATCH_SIZE);
    if (options.persistBatch) {
      this.persistBatchAdapter = options.persistBatch;
      this.persistAdapter = null;
    } else if (options.persist) {
      this.persistBatchAdapter = null;
      this.persistAdapter = options.persist;
    } else {
      this.persistBatchAdapter = (entries) => persistAppLogBatch(entries);
      this.persistAdapter = null;
    }
  }

  add(entry: Omit<AppLogEntry, "id">) {
    const full = sanitizeEntry({ ...entry, id: this.nextId++ });
    this.buffer.push(full);
    if (this.buffer.length > this.maxSize) {
      this.buffer.shift();
    }
    if (PERSIST_LEVELS.has(entry.level)) this.enqueuePersist(full);
  }

  // Rows are written serially (batched when a batch adapter is configured) from
  // a bounded queue, so a burst of log lines holds at most one database
  // connection and a fixed amount of memory. Entries past the bound stay in the
  // in-memory buffer; the database gets one row saying how many were left out.
  private enqueuePersist(entry: AppLogEntry): void {
    if (this.persistQueue.length >= this.maxPersistQueue) {
      this.droppedPersists += 1;
      return;
    }
    this.persistQueue.push(entry);
    if (!this.draining) this.startDrain();
  }

  private startDrain(): void {
    this.draining = this.drainPersistQueue().finally(() => {
      this.draining = null;
      // An entry queued after the loop saw an empty queue, but before this
      // callback ran, would otherwise wait for the next log line.
      if (this.persistQueue.length > 0 || this.droppedPersists > 0) this.startDrain();
    });
  }

  private async drainPersistQueue(): Promise<void> {
    if (this.persistBatchAdapter) {
      // Yield one microtask so synchronous bursts coalesce into the first batch
      // instead of issuing a single-row insert before enqueuing completes.
      await Promise.resolve();
    }
    for (;;) {
      if (this.persistQueue.length > 0) {
        if (this.persistBatchAdapter) {
          const batch = this.persistQueue.splice(0, this.persistBatchSize);
          await this.persistBatch(batch);
        } else {
          const entry = this.persistQueue.shift();
          if (entry) await this.persist(entry);
        }
        continue;
      }
      if (this.droppedPersists === 0) return;
      const dropped = this.droppedPersists;
      this.droppedPersists = 0;
      this.add({
        level: "warn",
        source: "platform",
        message: `${dropped} log entries were not written to the database because the write queue was full`,
        time: Date.now(),
      });
    }
  }

  /** Resolves once every queued entry has been handed to the database. */
  async flushPersisted(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async persist(entry: AppLogEntry) {
    if (!this.persistAdapter) return;
    try {
      // Re-sanitize at the adapter boundary so later buffer readers cannot
      // mutate a retained entry into a persistence bypass.
      await this.persistAdapter(sanitizeEntry(entry));
    } catch {
      // silently fail — DB may not be available during startup
    }
  }

  private async persistBatch(entries: AppLogEntry[]): Promise<void> {
    if (!this.persistBatchAdapter || entries.length === 0) return;
    try {
      // Re-sanitize at the adapter boundary so later buffer readers cannot
      // mutate a retained entry into a persistence bypass.
      await this.persistBatchAdapter(entries.map(sanitizeEntry));
    } catch (error) {
      // Other failures are ignored — DB may not be available during startup
      if (entries.length === 1 || !isRefusedValue(error)) return;
      const middle = entries.length >> 1;
      await this.persistBatch(entries.slice(0, middle));
      await this.persistBatch(entries.slice(middle));
    }
  }

  getEntries(opts: {
    level?: string;
    source?: string;
    search?: string;
    since?: number;
    limit?: number;
    offset?: number;
  }): { entries: AppLogEntry[]; total: number } {
    let filtered = this.buffer;

    if (opts.level && opts.level !== "all") {
      const lvl = opts.level.toLowerCase();
      const ORDER = ["trace", "debug", "info", "warn", "error", "fatal"];
      const minIdx = ORDER.indexOf(lvl);
      if (minIdx >= 0) {
        filtered = filtered.filter((e) => ORDER.indexOf(e.level) >= minIdx);
      }
    }

    if (opts.source && opts.source !== "all") {
      filtered = filtered.filter((e) => e.source === opts.source);
    }

    if (opts.since) {
      const since = opts.since;
      filtered = filtered.filter((e) => e.time >= since);
    }

    if (opts.search) {
      const q = opts.search.toLowerCase();
      filtered = filtered.filter(
        (e) =>
          e.message.toLowerCase().includes(q) ||
          e.source.toLowerCase().includes(q) ||
          (e.metadata !== undefined && JSON.stringify(e.metadata).toLowerCase().includes(q)),
      );
    }

    const total = filtered.length;
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? 100;
    const reversed = [...filtered].reverse();
    const entries = reversed.slice(offset, offset + limit);

    return { entries, total };
  }

  getSources(): string[] {
    const seen = new Set<string>();
    for (const e of this.buffer) seen.add(e.source);
    return Array.from(seen).sort();
  }

  createPinoStream(): Writable {
    const self = this;
    return new Writable({
      write(chunk: Buffer, _encoding: BufferEncoding, callback: (err?: Error | null) => void) {
        try {
          const raw = chunk.toString().trim();
          if (!raw) {
            callback();
            return;
          }
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const levelNum = typeof parsed.level === "number" ? parsed.level : 30;
          const level = LEVEL_MAP[levelNum] ?? "info";
          const source = typeof parsed.name === "string" ? parsed.name : "platform";
          const message = typeof parsed.msg === "string" ? parsed.msg : "";
          const time = typeof parsed.time === "number" ? parsed.time : Date.now();

          const metadata = Object.create(null) as Record<string, unknown>;
          for (const [k, v] of Object.entries(parsed)) {
            if (!OMIT_KEYS.has(k)) metadata[k] = v;
          }

          self.add({
            level,
            source,
            message,
            time,
            metadata: Object.keys(metadata).length ? metadata : undefined,
          });
        } catch {
          // ignore parse errors
        }
        callback();
      },
    });
  }
}

export const appLogger = new AppLogger();

const STORED_LEVELS = ["warn", "error", "fatal"] as const;
const STORED_SOURCES_DAYS = 30;
const STORED_SOURCES_MAX = 100;
const STORED_PAGE_MAX = 500;

export interface StoredAppLogQuery {
  level?: string;
  source?: string;
  search?: string;
  /** Epoch milliseconds; older rows are left out. */
  since?: number;
  limit: number;
  offset: number;
}

/** A `LIKE` pattern matching `text` literally, with the default `\` escape. */
function literalLikePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * Pages the warnings and errors kept in `app_log`, newest first, with the
 * memory viewer's filters. `sources` are the distinct sources of the last 30
 * days, independent of the filters, so the source picker stays complete.
 */
export async function listStoredAppLogs(
  query: StoredAppLogQuery,
  database: typeof db = db,
): Promise<{ entries: AppLogEntry[]; total: number; sources: string[] }> {
  const minimum = STORED_LEVELS.indexOf(
    query.level?.toLowerCase() as (typeof STORED_LEVELS)[number],
  );
  const levels = STORED_LEVELS.slice(Math.max(0, minimum));
  const conditions: (SQL | undefined)[] = [inArray(appLog.level, [...levels])];
  if (query.source && query.source !== "all") conditions.push(eq(appLog.source, query.source));
  if (query.search) {
    const pattern = literalLikePattern(query.search);
    conditions.push(
      or(ilike(appLog.message, pattern), ilike(sql`${appLog.metadata}::text`, pattern)),
    );
  }
  if (query.since !== undefined && Number.isFinite(query.since)) {
    // PostgreSQL parses a leading plus on an extended ISO year as a time zone.
    const since = new Date(query.since).toISOString().replace(/^\+/, "");
    conditions.push(gte(appLog.createdAt, sql`${since}::timestamptz`));
  }
  const where = and(...conditions);
  const limit = Math.max(0, Math.min(Math.trunc(query.limit), STORED_PAGE_MAX));
  const offset = Math.max(0, Math.trunc(query.offset));
  const sourcesSince = new Date(Date.now() - STORED_SOURCES_DAYS * 86_400_000).toISOString();

  const [rows, [counted], sourceRows] = await Promise.all([
    database
      .select({
        id: appLog.id,
        level: appLog.level,
        source: appLog.source,
        message: appLog.message,
        metadata: appLog.metadata,
        createdAt: appLog.createdAt,
      })
      .from(appLog)
      .where(where)
      .orderBy(desc(appLog.createdAt), desc(appLog.id))
      .limit(limit)
      .offset(offset),
    database.select({ total: count() }).from(appLog).where(where),
    database
      .selectDistinct({ source: appLog.source })
      .from(appLog)
      .where(gte(appLog.createdAt, sql`${sourcesSince}::timestamptz`))
      .orderBy(asc(appLog.source))
      .limit(STORED_SOURCES_MAX),
  ]);

  return {
    entries: rows.map((row) => ({
      id: Number(row.id),
      level: row.level,
      source: row.source,
      message: row.message,
      time: new Date(row.createdAt).getTime(),
      ...(row.metadata !== null && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? { metadata: row.metadata as Record<string, unknown> }
        : {}),
    })),
    total: Number(counted?.total ?? 0),
    sources: sourceRows.map((row) => row.source),
  };
}
