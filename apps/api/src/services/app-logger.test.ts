import { Writable } from "node:stream";
import { drizzle } from "drizzle-orm/pg-proxy";
import { assert, describe, expect, it, vi } from "vitest";
import type { db } from "../db";
import { createProcessLogger } from "../process-logger";
import {
  type AppLogEntry,
  AppLogger,
  listStoredAppLogs,
  persistAppLogBatch,
} from "./app-logger.js";

const PRIVATE_URL =
  "https://fixture-user:fixture-pass@logs.example.test/private/share?token=fixture-token#fixture-fragment";
const PRIVATE_MARKERS = [
  "fixture-user",
  "fixture-pass",
  "private/share",
  "fixture-token",
  "fixture-fragment",
  "fixture-cookie",
  "fixture-secret",
];

function stringify(value: unknown): string {
  return JSON.stringify(value);
}

function unsafeMetadata(): Record<string, unknown> {
  return {
    safe: "kept",
    nested: {
      cookie: "session=fixture-cookie",
      clientSecret: "fixture-secret",
      upstream: `failed at ${PRIVATE_URL}`,
    },
  };
}

describe("AppLogger sanitization boundary", () => {
  it("stores the same final interpolated message that the console receives", () => {
    const consoleChunks: string[] = [];
    const consoleStream = new Writable({
      write(chunk, _encoding, callback) {
        consoleChunks.push(String(chunk));
        callback();
      },
    });
    const appLogger = new AppLogger({ persist: async () => {} });
    const logger = createProcessLogger("info", consoleStream, appLogger.createPinoStream());

    logger.warn({ safe: "kept" }, "%s%s", "Bearer ", "fixture-shared-boundary-token");

    const consoleRecord = JSON.parse(consoleChunks.join("")) as Record<string, unknown>;
    const [stored] = appLogger.getEntries({}).entries;
    assert.isDefined(stored);
    expect(consoleRecord.msg).toBe("Bearer [redacted]");
    expect(stored.message).toBe(consoleRecord.msg);
    expect(stored.metadata).toMatchObject({ safe: "kept" });
    expect(consoleChunks.join("")).not.toContain("fixture-shared-boundary-token");
    expect(JSON.stringify(stored)).not.toContain("fixture-shared-boundary-token");
  });

  it("gives stdout and AppLogger the same bounded child-aware record", () => {
    const consoleChunks: string[] = [];
    const consoleStream = new Writable({
      write(chunk, _encoding, callback) {
        consoleChunks.push(String(chunk));
        callback();
      },
    });
    const appLogger = new AppLogger({ persist: async () => {} });
    let logger = createProcessLogger("info", consoleStream, appLogger.createPinoStream()).child({
      correlationId: "kept-correlation",
      safeChild: PRIVATE_URL,
    });
    for (let index = 0; index < 20; index += 1) {
      logger = logger.child({ [`field${index}`]: "x".repeat(2_048) });
    }

    logger.warn(
      { safeStructured: "kept-structured" },
      "https://example.test/private?token=%s",
      "fixture-parity-token",
    );

    const consoleRecord = JSON.parse(consoleChunks.join("")) as Record<string, unknown>;
    const [stored] = appLogger.getEntries({}).entries;
    assert.isDefined(stored);
    expect(consoleRecord.msg).toBe("[redacted-url]");
    expect(stored.message).toBe(consoleRecord.msg);
    expect(consoleRecord).toMatchObject({ correlationId: "kept-correlation" });
    expect(stored.metadata).toMatchObject({ correlationId: "kept-correlation" });
    const { level, time, pid, hostname, name, msg, ...consoleMetadata } = consoleRecord;
    expect({ level, time, pid, hostname, name, msg }).toMatchObject({ level: 40 });
    expect(Buffer.byteLength(JSON.stringify(consoleMetadata), "utf8")).toBeLessThanOrEqual(
      16 * 1_024,
    );
    expect(consoleChunks.join("")).not.toMatch(
      /fixture-user|fixture-pass|fixture-token|fixture-parity-token|private\/share/,
    );
    expect(JSON.stringify(stored)).not.toMatch(
      /fixture-user|fixture-pass|fixture-token|fixture-parity-token|private\/share/,
    );
  });

  it("sanitizes and detaches metadata before placing an entry in the in-memory buffer", () => {
    const logger = new AppLogger();
    const metadata = unsafeMetadata();

    logger.add({
      level: "info",
      source: "fixture",
      message: `fetch failed at ${PRIVATE_URL}`,
      time: 1,
      metadata,
    });
    (metadata.nested as Record<string, unknown>).safeAfterAdd = PRIVATE_URL;

    const [entry] = logger.getEntries({}).entries;
    assert.isDefined(entry);
    const output = stringify(entry);
    expect(entry.message).toContain("[redacted-url]");
    expect(entry.metadata).toMatchObject({
      safe: "kept",
      nested: {
        cookie: "[redacted]",
        clientSecret: "[redacted]",
        upstream: "failed at [redacted-url]",
      },
    });
    expect(output).not.toContain("safeAfterAdd");
    for (const marker of PRIVATE_MARKERS) expect(output).not.toContain(marker);
  });

  it("finds text in the metadata as well as in the message and source", () => {
    const logger = new AppLogger({ persist: async () => {} });
    logger.add({
      level: "error",
      source: "jobs",
      message: "Build failed",
      time: 1,
      metadata: { region: "Bavaria" },
    });
    logger.add({ level: "info", source: "platform", message: "Started", time: 2 });

    const found = (search: string) =>
      logger.getEntries({ search }).entries.map(({ message }) => message);
    expect(found("bavaria")).toEqual(["Build failed"]);
    expect(found("start")).toEqual(["Started"]);
    expect(found("undefined")).toEqual([]);
  });

  it("sanitizes a warning before the persistence adapter observes it", async () => {
    const persisted: AppLogEntry[] = [];
    const persist = vi.fn(async (entry: AppLogEntry) => {
      persisted.push(entry);
    });
    const logger = new AppLogger({ persist });

    logger.add({
      level: "warn",
      source: "fixture",
      message: `provider returned ${PRIVATE_URL} with Bearer fixture-bearer-token`,
      time: 2,
      metadata: unsafeMetadata(),
    });

    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    const output = stringify(persisted[0]);
    expect(output).toContain("[redacted-url]");
    expect(output).toContain("Bearer [redacted]");
    for (const marker of [...PRIVATE_MARKERS, "fixture-bearer-token"])
      expect(output).not.toContain(marker);
  });

  it("does not persist levels below warn", async () => {
    const persist = vi.fn(async (_entry: AppLogEntry) => {});
    const logger = new AppLogger({ persist });

    logger.add({ level: "info", source: "fixture", message: "safe", time: 3 });
    await Promise.resolve();

    expect(persist).not.toHaveBeenCalled();
  });

  it("sanitizes parsed Pino records before buffering them", async () => {
    const logger = new AppLogger();
    const stream = logger.createPinoStream();
    const rawRecord = JSON.stringify({
      level: 40,
      name: "fixture",
      msg: `failed at ${PRIVATE_URL}`,
      time: 4,
      authorization: "Bearer fixture-bearer-token",
      nested: unsafeMetadata(),
    });

    await new Promise<void>((resolve, reject) => {
      stream.write(`${rawRecord}\n`, (error) => (error ? reject(error) : resolve()));
    });

    const [entry] = logger.getEntries({}).entries;
    assert.isDefined(entry);
    const output = stringify(entry);
    expect(output).toContain("[redacted-url]");
    expect(entry.metadata).toMatchObject({ authorization: "[redacted]" });
    for (const marker of [...PRIVATE_MARKERS, "fixture-bearer-token"])
      expect(output).not.toContain(marker);
  });

  it("retains dangerous parsed keys only as owned redacted metadata", async () => {
    const logger = new AppLogger();
    const stream = logger.createPinoStream();
    const rawRecord =
      '{"level":40,"msg":"failed","time":4,"__proto__":{"secret":"fixture-prototype-secret"}}';

    await new Promise<void>((resolve, reject) => {
      stream.write(`${rawRecord}\n`, (error) => (error ? reject(error) : resolve()));
    });

    const [entry] = logger.getEntries({}).entries;
    assert.isDefined(entry);
    expect(Object.getOwnPropertyDescriptor(entry.metadata ?? {}, "__proto__")?.value).toBe(
      "[redacted]",
    );
    expect(JSON.stringify(entry)).not.toContain("fixture-prototype-secret");
    expect(({} as { secret?: string }).secret).toBeUndefined();
  });

  it("never invokes metadata accessors in the buffer or persistence path", async () => {
    let getterCalls = 0;
    const metadata = {} as Record<string, unknown>;
    Object.defineProperty(metadata, "computed", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return PRIVATE_URL;
      },
    });
    const persist = vi.fn(async (_entry: AppLogEntry) => {});
    const logger = new AppLogger({ persist });

    logger.add({ level: "error", source: "fixture", message: "failed", time: 5, metadata });

    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    expect(getterCalls).toBe(0);
    expect(stringify(logger.getEntries({}).entries)).not.toContain(PRIVATE_URL);
  });

  it("redacts root and nested metadata proxies before any trap at both boundaries", async () => {
    const calls = { getPrototypeOf: 0, ownKeys: 0, getOwnPropertyDescriptor: 0, get: 0 };
    const handler: ProxyHandler<object> = {
      getPrototypeOf(target) {
        calls.getPrototypeOf += 1;
        return Reflect.getPrototypeOf(target);
      },
      ownKeys(target) {
        calls.ownKeys += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, property) {
        calls.getOwnPropertyDescriptor += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      get(target, property, receiver) {
        calls.get += 1;
        return Reflect.get(target, property, receiver);
      },
    };
    const rootProxy = new Proxy({ privateValue: PRIVATE_URL }, handler);
    const nestedProxy = new Proxy([PRIVATE_URL], handler);
    const persisted: AppLogEntry[] = [];
    const persist = vi.fn(async (entry: AppLogEntry) => {
      persisted.push(entry);
    });
    const logger = new AppLogger({ persist });

    logger.add({
      level: "warn",
      source: "fixture",
      message: "proxy metadata",
      time: 6,
      metadata: rootProxy as Record<string, unknown>,
    });
    logger.add({
      level: "warn",
      source: "fixture",
      message: "nested proxy metadata",
      time: 7,
      metadata: { nestedProxy },
    });

    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(2));
    expect(calls).toEqual({ getPrototypeOf: 0, ownKeys: 0, getOwnPropertyDescriptor: 0, get: 0 });
    expect(logger.getEntries({}).entries.map((entry) => entry.metadata)).toEqual([
      { nestedProxy: "[redacted]" },
      { value: "[redacted]" },
    ]);
    expect(stringify(persisted)).not.toContain(PRIVATE_URL);
  });
});

describe("AppLogger persistence queue", () => {
  it("writes one row at a time and drops past its bound with a single summary row", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const persisted: AppLogEntry[] = [];
    const persist = vi.fn(async (entry: AppLogEntry) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gate;
      persisted.push(entry);
      inFlight -= 1;
    });
    const logger = new AppLogger({ persist, maxPersistQueue: 3 });

    for (let index = 0; index < 10; index += 1) {
      logger.add({ level: "error", source: "test", message: `failure ${index}`, time: Date.now() });
    }
    release();
    await logger.flushPersisted();

    expect(maxInFlight).toBe(1);
    expect(persisted.map((entry) => entry.message)).toEqual([
      "failure 0",
      "failure 1",
      "failure 2",
      "failure 3",
      "6 log entries were not written to the database because the write queue was full",
    ]);
    expect(logger.getEntries({ limit: 20 }).total).toBe(11);
  });

  it("batches up to 100 entries per SQL roundtrip in FIFO order with at most one batch in flight", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const batchSizes: number[] = [];
    const persisted: AppLogEntry[] = [];
    const persistBatch = vi.fn(async (entries: AppLogEntry[]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      batchSizes.push(entries.length);
      await Promise.resolve();
      persisted.push(...entries);
      inFlight -= 1;
    });
    const logger = new AppLogger({ persistBatch, maxPersistQueue: 1_000 });

    for (let index = 0; index < 1_000; index += 1) {
      logger.add({
        level: "error",
        source: "upstream",
        message: `batch failure ${index} with Bearer fixture-secret-token`,
        time: index + 1,
      });
    }
    await logger.flushPersisted();

    expect(maxInFlight).toBe(1);
    expect(persistBatch).toHaveBeenCalledTimes(10);
    expect(batchSizes).toEqual(Array(10).fill(100));
    expect(persisted).toHaveLength(1_000);
    expect(persisted[0]?.message).toBe("batch failure 0 with Bearer [redacted]");
    expect(persisted[999]?.message).toBe("batch failure 999 with Bearer [redacted]");
    expect(stringify(persisted)).not.toContain("fixture-secret-token");
  });

  it("persists a 5,000-entry outage burst with zero dropped logs when batched", async () => {
    let batchCount = 0;
    let persistedCount = 0;
    const persistBatch = vi.fn(async (entries: AppLogEntry[]) => {
      batchCount += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      persistedCount += entries.length;
    });
    const logger = new AppLogger({ persistBatch, maxPersistQueue: 1_000 });

    for (let wave = 0; wave < 50; wave += 1) {
      for (let i = 0; i < 100; i += 1) {
        logger.add({
          level: "error",
          source: "upstream",
          message: `outage wave ${wave} entry ${i}`,
          time: Date.now(),
        });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await logger.flushPersisted();

    expect(persistedCount).toBe(5_000);
    expect(batchCount).toBeLessThanOrEqual(60);
    const warnings = logger
      .getEntries({ source: "platform", limit: 20 })
      .entries.filter((entry) => entry.message.includes("not written"));
    expect(warnings).toHaveLength(0);
  });

  it("recovers cleanly after a transient DB error during a batched write and preserves flushPersisted ordering", async () => {
    let calls = 0;
    const persisted: string[] = [];
    const persistBatch = vi.fn(async (entries: AppLogEntry[]) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("ECONNRESET: transient DB drop");
      }
      persisted.push(...entries.map((entry) => entry.message));
    });
    const logger = new AppLogger({ persistBatch, persistBatchSize: 2, maxPersistQueue: 10 });

    logger.add({ level: "error", source: "api", message: "dropped-by-outage-1", time: 1 });
    logger.add({ level: "error", source: "api", message: "dropped-by-outage-2", time: 2 });
    logger.add({ level: "error", source: "api", message: "recovered-3", time: 3 });
    logger.add({ level: "error", source: "api", message: "recovered-4", time: 4 });
    await logger.flushPersisted();

    expect(calls).toBe(2);
    expect(persisted).toEqual(["recovered-3", "recovered-4"]);

    // Follow-up entries after recovery continue draining normally.
    logger.add({ level: "warn", source: "api", message: "follow-up-5", time: 5 });
    await logger.flushPersisted();
    expect(persisted).toEqual(["recovered-3", "recovered-4", "follow-up-5"]);
  });

  it("splits a batch the server refused, but not one it may have stored", async () => {
    const refused = new Error("Failed query", {
      cause: Object.assign(new Error("invalid byte sequence"), { code: "22021" }),
    });
    const connectionLost = new Error("Failed query", {
      cause: Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }),
    });
    const attempt = async (failure: unknown) => {
      const persisted: string[] = [];
      const persistBatch = vi.fn(async (entries: AppLogEntry[]) => {
        if (entries.some((entry) => entry.message === "bad")) throw failure;
        persisted.push(...entries.map((entry) => entry.message));
      });
      const logger = new AppLogger({ persistBatch });
      for (const message of ["first", "second", "bad", "fourth", "last"]) {
        logger.add({ level: "error", source: "api", message, time: 1 });
      }
      await logger.flushPersisted();
      return { persisted, statements: persistBatch.mock.calls.length };
    };

    expect((await attempt(refused)).persisted).toEqual(["first", "second", "fourth", "last"]);
    for (const failure of [connectionLost, null]) {
      expect(await attempt(failure)).toEqual({ persisted: [], statements: 1 });
    }
  });

  it("enforces maxPersistQueue and emits a single overflow summary row in batch mode", async () => {
    const batches: string[][] = [];
    const persistBatch = vi.fn(async (entries: AppLogEntry[]) => {
      batches.push(entries.map((entry) => entry.message));
    });
    const logger = new AppLogger({ persistBatch, maxPersistQueue: 3, persistBatchSize: 2 });

    for (let index = 0; index < 8; index += 1) {
      logger.add({ level: "error", source: "test", message: `burst ${index}`, time: index });
    }
    await logger.flushPersisted();

    expect(batches).toEqual([
      ["burst 0", "burst 1"],
      ["burst 2"],
      ["5 log entries were not written to the database because the write queue was full"],
    ]);
  });

  it("issues one multi-row INSERT via persistAppLogBatch", async () => {
    const executed: Array<{ query: string; params: unknown[] }> = [];
    const database = drizzle(async (query, params) => {
      executed.push({ query, params });
      return { rows: [] };
    });

    await persistAppLogBatch(
      [
        { id: 1, level: "warn", source: "api", message: "first", time: 1 },
        { id: 2, level: "error", source: "api", message: "second", time: 2, metadata: { a: 1 } },
        { id: 3, level: "fatal", source: "api", message: "third", time: 3 },
      ],
      database as unknown as typeof db,
    );

    expect(executed).toHaveLength(1);
    expect(executed[0]?.query).toContain('insert into "app_log"');
    expect(executed[0]?.query).toContain(
      "(default, $1, $2, $3, $4, default), (default, $5, $6, $7, $8, default), (default, $9, $10, $11, $12, default)",
    );
    expect(executed[0]?.params).toHaveLength(12);
  });

  it("writes an entry with metadata to the database", async () => {
    const params: unknown[] = [];
    const database = drizzle(async (_query, values) => {
      params.push(...values);
      return { rows: [] };
    });
    const logger = new AppLogger({
      persistBatch: (entries) => persistAppLogBatch(entries, database as unknown as typeof db),
    });

    logger.createPinoStream().write(JSON.stringify({ level: 50, msg: "failed", statusCode: 502 }));
    await logger.flushPersisted();

    expect(params).toEqual(["error", "platform", "failed", '{"statusCode":502}']);
  });
});

it.each([
  [253402300800000, "010000-01-01T00:00:00.000Z"],
  [8640000000000000, "275760-09-13T00:00:00.000Z"],
] as const)(
  "binds an unsigned PostgreSQL year for stored logs since %s",
  async (since, timestamp) => {
    const bindings: unknown[][] = [];
    const database = drizzle(async (_sql, params) => {
      bindings.push(params);
      return { rows: [] };
    });
    await listStoredAppLogs({ since, limit: 1, offset: 0 }, database as unknown as typeof db);
    expect(bindings.flat()).toContain(timestamp);
  },
);
