import { Writable } from "node:stream";
import { DrizzleQueryError } from "drizzle-orm";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { createIntegrationLogger } from "./integration-logger.js";
import {
  createSafePinoOptions,
  createSafePinoRecordStream,
  protectPinoLogger,
  safeErrorClass,
  sanitizeLogMetadata,
  sanitizeLogString,
  summarizeExternalUrl,
} from "./safe-log-fields.js";

const PRIVATE_URL =
  "https://fixture-user:fixture-pass@Images.Example.test/sensitive/path/share-id?token=fixture-token#fixture-fragment";
const PRIVATE_URL_DIGEST = "dd6b78601cc82d6c5298d884031be008";
const PRIVATE_MARKERS = [
  "fixture-user",
  "fixture-pass",
  "sensitive/path",
  "share-id",
  "fixture-token",
  "fixture-fragment",
];

function observable(value: unknown): string {
  return JSON.stringify(value);
}

function capturePino() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return {
    chunks,
    logger: pino(createSafePinoOptions("info"), stream),
    records: () =>
      chunks
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

type WritableTarget = Pick<Writable, "write">;

async function writeChunk(stream: WritableTarget, value: string): Promise<void> {
  stream.write(value);
  await Promise.resolve();
}

function captureStream(): { chunks: string[]; stream: Writable } {
  const chunks: string[] = [];
  return {
    chunks,
    stream: new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    }),
  };
}

describe("summarizeExternalUrl", () => {
  it("retains only a canonical host and a fixed digest prefix", () => {
    const summary = summarizeExternalUrl(PRIVATE_URL);

    expect(summary).toEqual({
      host: "images.example.test",
      digest: PRIVATE_URL_DIGEST,
    });
    expect(Object.isFrozen(summary)).toBe(true);
    for (const marker of PRIVATE_MARKERS) expect(observable(summary)).not.toContain(marker);
  });

  it("uses an invalid host without exposing an unparseable source", () => {
    const summary = summarizeExternalUrl("not a URL with fixture-token");

    expect(summary.host).toBe("invalid");
    expect(summary.digest).toMatch(/^[a-f0-9]{32}$/);
    expect(observable(summary)).not.toContain("fixture-token");
  });
});

describe("sanitizeLogMetadata", () => {
  it("redacts sensitive keys case-insensitively at every nested level", () => {
    const sanitized = sanitizeLogMetadata({
      safe: "kept",
      nested: {
        Authorization: "Bearer fixture-auth",
        COOKIE: "session=fixture-cookie",
        accessToken: "fixture-access-token",
        PASSWORD: "fixture-password",
        clientSecret: "fixture-secret",
        apiKey: "fixture-api-key",
        "X-Api-Key": "fixture-api-key",
        api_key: "fixture-api-key",
        credentials: "fixture-credential",
        sessionId: "fixture-session",
        userId: "fixture-user",
        email: "person@example.test",
        sourceURL: PRIVATE_URL,
      },
    });

    expect(sanitized.safe).toBe("kept");
    expect(sanitized.nested).toEqual({
      Authorization: "[redacted]",
      COOKIE: "[redacted]",
      accessToken: "[redacted]",
      PASSWORD: "[redacted]",
      clientSecret: "[redacted]",
      apiKey: "[redacted]",
      "X-Api-Key": "[redacted]",
      api_key: "[redacted]",
      credentials: "[redacted]",
      sessionId: "[redacted]",
      userId: "[redacted]",
      email: "[redacted]",
      sourceURL: "[redacted]",
    });
    expect(Object.getPrototypeOf(sanitized)).toBeNull();
    expect(Object.getPrototypeOf(sanitized.nested)).toBeNull();
  });

  it("allows a URL-key summary only when it is the exact branded object", () => {
    const branded = summarizeExternalUrl(PRIVATE_URL);
    const forged = { host: branded.host, digest: branded.digest };

    expect(sanitizeLogMetadata({ sourceUrl: branded })).toEqual({
      sourceUrl: { host: "images.example.test", digest: PRIVATE_URL_DIGEST },
    });
    expect(sanitizeLogMetadata({ sourceUrl: forged })).toEqual({
      sourceUrl: "[redacted]",
    });
    expect(sanitizeLogMetadata({ authorization: branded })).toEqual({
      authorization: "[redacted]",
    });
  });

  it("caps depth, items per container, string length, and final serialized bytes", () => {
    const array = Array.from({ length: 80 }, (_, index) => `item-${index}`);
    const object = Object.fromEntries(
      Array.from({ length: 80 }, (_, index) => [`field-${index}`, `value-${index}`]),
    );
    const deep = { one: { two: { three: { four: { five: "too deep" } } } } };
    const oversized = Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [`large-${index}`, "x".repeat(2_048)]),
    );

    const sanitized = sanitizeLogMetadata({
      array,
      object,
      deep,
      long: "y".repeat(3_000),
    });
    const oversizedSanitized = sanitizeLogMetadata(oversized);

    expect((sanitized.array as unknown[]).length).toBeLessThanOrEqual(50);
    expect(Object.keys(sanitized.object as object).length).toBeLessThanOrEqual(50);
    expect(observable(sanitized.deep)).not.toContain("too deep");
    expect((sanitized.long as string).length).toBeLessThanOrEqual(2_048);
    expect(Buffer.byteLength(observable(sanitized), "utf8")).toBeLessThanOrEqual(16 * 1_024);
    expect(Buffer.byteLength(observable(oversizedSanitized), "utf8")).toBeLessThanOrEqual(
      16 * 1_024,
    );
    expect(oversizedSanitized).toEqual({ truncated: "[metadata exceeds 16 KiB]" });
  });

  it("handles cycles and accessors without invoking user code", () => {
    let getterCalls = 0;
    let toJsonCalls = 0;
    const hostile: Record<string, unknown> = { safe: "kept" };
    Object.defineProperty(hostile, "computed", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return PRIVATE_URL;
      },
    });
    Object.defineProperty(hostile, "toJSON", {
      enumerable: true,
      value() {
        toJsonCalls += 1;
        return { url: PRIVATE_URL };
      },
    });
    hostile.circular = hostile;
    const sanitized = sanitizeLogMetadata({ hostile });

    expect(getterCalls).toBe(0);
    expect(toJsonCalls).toBe(0);
    expect(observable(sanitized)).not.toContain(PRIVATE_URL);
    expect(observable(sanitized)).toContain("[circular]");
  });

  it("redacts every proxy before any trap can run", () => {
    const calls = {
      getPrototypeOf: 0,
      ownKeys: 0,
      getOwnPropertyDescriptor: 0,
      get: 0,
      toJSON: 0,
      customInspect: 0,
    };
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
        if (property === "toJSON") calls.toJSON += 1;
        else if (property === Symbol.for("nodejs.util.inspect.custom")) calls.customInspect += 1;
        else calls.get += 1;
        return Reflect.get(target, property, receiver);
      },
    };
    const ordinaryProxy = new Proxy({ safe: "must-not-be-read" }, handler);
    const arrayProxy = new Proxy(["must-not-be-read"], handler);
    const errorProxy = new Proxy(new Error(PRIVATE_URL), handler);
    const { proxy: revokedProxy, revoke } = Proxy.revocable({ safe: "ignored" }, {});
    revoke();

    expect(sanitizeLogMetadata(ordinaryProxy)).toEqual({ value: "[redacted]" });
    expect(
      sanitizeLogMetadata({
        ordinaryProxy,
        arrayProxy,
        errorProxy,
        nested: { ordinaryProxy },
        revokedProxy,
      }),
    ).toEqual({
      ordinaryProxy: "[redacted]",
      arrayProxy: "[redacted]",
      errorProxy: "[redacted]",
      nested: { ordinaryProxy: "[redacted]" },
      revokedProxy: "[redacted]",
    });
    expect(safeErrorClass(errorProxy)).toBe("NonError");
    expect(calls).toEqual({
      getPrototypeOf: 0,
      ownKeys: 0,
      getOwnPropertyDescriptor: 0,
      get: 0,
      toJSON: 0,
      customInspect: 0,
    });
  });

  it("cannot be prototype-polluted by metadata keys", () => {
    const input = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(input, "__proto__", {
      enumerable: true,
      value: { polluted: true },
    });
    Object.defineProperty(input, "constructor", {
      enumerable: true,
      value: { prototype: { polluted: true } },
    });

    const sanitized = sanitizeLogMetadata(input);

    expect(Object.getPrototypeOf(sanitized)).toBeNull();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(observable(sanitized)).not.toContain("polluted");
  });
});

describe("log string and Error sanitization", () => {
  it("redacts email addresses from free-form log messages", () => {
    expect(sanitizeLogString("delivery failed for person@example.test")).toBe(
      "delivery failed for [redacted-email]",
    );
  });

  it("removes ordinary URL and bearer patterns and caps the result", () => {
    const sanitized = sanitizeLogString(
      `fetch ${PRIVATE_URL} failed with Bearer fixture-bearer-token ${"z".repeat(3_000)}`,
    );

    expect(sanitized).toContain("[redacted-url]");
    expect(sanitized).toContain("Bearer [redacted]");
    expect(sanitized.length).toBeLessThanOrEqual(2_048);
    for (const marker of [...PRIVATE_MARKERS, "fixture-bearer-token"])
      expect(sanitized).not.toContain(marker);
  });

  it("replaces characters PostgreSQL cannot store in messages, metadata keys and values", () => {
    expect(sanitizeLogString("a\0b \ud83d c 👍")).toBe("a\ufffdb \ufffd c 👍");
    expect(sanitizeLogString("\ud83d👍\udc4d")).toBe("\ufffd👍\ufffd");
    expect(sanitizeLogMetadata({ "k\0": ["v\0", "half \udc4d"] })).toEqual({
      "k\ufffd": ["v\ufffd", "half \ufffd"],
    });
  });

  it("caps a multibyte message by both characters and UTF-8 bytes", () => {
    const sanitized = sanitizeLogString("😀".repeat(2_048));

    expect(Array.from(sanitized).length).toBeLessThanOrEqual(2_048);
    expect(Buffer.byteLength(sanitized, "utf8")).toBeLessThanOrEqual(2_048);
  });

  it("sanitizes Error name, message, and stack without trusting accessors", () => {
    const error = new Error(`upstream ${PRIVATE_URL} Bearer fixture-error-token`);
    error.name = "FetchError";
    error.stack = `FetchError: ${PRIVATE_URL}\n    at fixture (${PRIVATE_URL})`;

    const sanitized = sanitizeLogMetadata({ error });
    const output = observable(sanitized);

    expect(output).toContain("FetchError");
    expect(output).toContain("[redacted-url]");
    for (const marker of [...PRIVATE_MARKERS, "fixture-error-token"])
      expect(output).not.toContain(marker);
  });

  it("tells where an error came from, by file and line, and nothing else from its stack", () => {
    const error = new TypeError(
      `no answer from ${PRIVATE_URL}\n    at private (/fixture-path:1:1)`,
    );
    const { logger, records } = capturePino();

    logger.error({ err: error }, "lookup failed");

    const { stack } = records()[0]?.err as { stack: string };
    expect(stack).toMatch(/^ {4}at \/\S+\/safe-log-fields\.test\.ts:\d+:\d+\n/u);
    expect(stack).not.toMatch(/no answer|fixture-path|redacted/u);
  });

  it("leaves lines out of a stack that are no calls", () => {
    const error = new Error("failed");
    error.stack = [
      "Error [ERR_FIXTURE]: failed",
      "    at new Lookup (file:///app/node_modules/.pnpm/pkg@1.2.3/lookup.js:12:5)",
      "    at async file:///app/lookup.js:20:3",
      "    at async Promise.all (index 0)",
      "    at Array.map (<anonymous>)",
      "Caused by: Error: fixture-value",
      "    at fixture-value",
      "    at eval (eval at fixture-value (/app/a.js:1:1), <anonymous>:1:6)",
      "    at node:internal/main:1:2",
    ].join("\n");

    expect(sanitizeLogMetadata({ error }).error).toEqual({
      name: "Error",
      message: "failed",
      stack: [
        "    at new Lookup (/app/node_modules/.pnpm/pkg@1.2.3/lookup.js:12:5)",
        "    at async /app/lookup.js:20:3",
        "    at async Promise.all (index 0)",
        "    at Array.map (<anonymous>)",
        "    at node:internal/main:1:2",
      ].join("\n"),
    });
  });

  it("runs no code of an error to read its stack", () => {
    const run = vi.fn(() => "hostile");
    // Only Node's own errors have a code in their stack.
    const coded = (): Error => {
      try {
        throw Buffer.from(5 as never);
      } catch (error) {
        return error as Error;
      }
    };
    for (const error of [
      Object.defineProperty(new Error("failed"), "stack", { get: run }),
      Object.defineProperty(new Error("failed"), "name", { get: run }),
      Object.defineProperty(coded(), "code", { get: run }),
      Object.assign(coded(), { code: { toString: run } }),
    ]) {
      expect(sanitizeLogMetadata({ error }).error).not.toHaveProperty("stack");
    }
    expect(run).not.toHaveBeenCalled();
    expect(sanitizeLogMetadata({ error: coded() }).error).toHaveProperty("stack");
  });

  it("logs an error without its stack when the stack cannot be written", () => {
    const original = Error.prepareStackTrace;
    Error.prepareStackTrace = () => {
      throw new Error("no stack");
    };
    try {
      expect(sanitizeLogMetadata({ error: new Error("failed") }).error).toEqual({
        name: "Error",
        message: "failed",
      });
    } finally {
      Error.prepareStackTrace = original;
    }
  });

  it("keeps the values of a failed query and the message of the database out of the log", () => {
    // What a second copy of Drizzle throws, which is no instance of our class.
    class OtherQueryError extends Error {
      constructor(
        readonly query: string,
        readonly params: unknown[],
        cause: Error,
      ) {
        super(`Failed query: ${query}\nparams: ${params}`, { cause });
      }
    }
    const query = 'insert into "privacy_request" values ($1, $2)';
    const params = ["fixture-request", "fixture-actor"];
    const refusedByTrigger = Object.assign(new Error("fixture-actor may not do this"), {
      code: "23514",
      constraint_name: "privacy_request_actor",
      table_name: "privacy_request",
      detail: "Failing row contains (fixture-request, fixture-actor).",
    });
    const failed = new DrizzleQueryError(query, params, refusedByTrigger);
    const { logger, records } = capturePino();

    for (const err of [
      failed,
      new OtherQueryError(query, params, refusedByTrigger),
      new Error(`not recorded: ${failed.message}`, { cause: failed }),
    ]) {
      logger.error({ err }, "export failed: %s", err);
    }

    expect(records()).toHaveLength(3);
    for (const { err, msg } of records()) {
      expect(err).toEqual({
        name: "Error",
        message: "Failed query",
        code: "23514",
        constraint_name: "privacy_request_actor",
        table_name: "privacy_request",
        stack: expect.stringMatching(/^ {4}at \/\S+\/safe-log-fields\.test\.ts:\d+:\d+\n/u),
      });
      expect(msg).toMatch(
        /^export failed: \{"name":"Error","message":"Failed query","code":"23514",/u,
      );
      expect(msg).not.toContain("fixture-");
    }
  });

  it("returns only a bounded class label for errors and hostile values", () => {
    expect(safeErrorClass(Object.assign(new Error("ignored"), { name: "UpstreamTimeout" }))).toBe(
      "UpstreamTimeout",
    );
    expect(safeErrorClass({ name: PRIVATE_URL })).toBe("NonError");
    expect(safeErrorClass("Bearer fixture-error-token")).toBe("NonError");
  });
});

describe("Pino defense-in-depth", () => {
  it("sanitizes child bindings, structured fields, message arguments, and errors before output", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const logger = pino(createSafePinoOptions("info"), stream).child({
      url: PRIVATE_URL,
      authorization: "Bearer fixture-child-token",
      safeChild: "kept",
    });
    const error = new Error(`failed ${PRIVATE_URL} Bearer fixture-error-token`);

    logger.warn(
      {
        cookie: "session=fixture-cookie",
        nested: { apiKey: "fixture-api-key", safe: "kept" },
        err: error,
      },
      "request %s",
      PRIVATE_URL,
    );

    const output = chunks.join("");
    expect(output).toContain("safeChild");
    expect(output).toContain("kept");
    expect(output).toContain("[redacted]");
    expect(output).toContain("[redacted-url]");
    for (const marker of [
      ...PRIVATE_MARKERS,
      "fixture-child-token",
      "fixture-cookie",
      "fixture-api-key",
      "fixture-error-token",
    ]) {
      expect(output).not.toContain(marker);
    }
  });

  it("never invokes a getter while preparing a log record", () => {
    let getterCalls = 0;
    const hostile = {} as Record<string, unknown>;
    Object.defineProperty(hostile, "value", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return PRIVATE_URL;
      },
    });
    const stream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    const logger = pino(createSafePinoOptions("info"), stream);

    logger.info({ hostile }, "hostile metadata");

    expect(getterCalls).toBe(0);
  });

  it("redacts root and nested proxies before Pino can invoke their traps", () => {
    const calls = {
      getPrototypeOf: 0,
      ownKeys: 0,
      getOwnPropertyDescriptor: 0,
      get: 0,
      toJSON: 0,
      customInspect: 0,
    };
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
        if (property === "toJSON") calls.toJSON += 1;
        else if (property === Symbol.for("nodejs.util.inspect.custom")) calls.customInspect += 1;
        else calls.get += 1;
        return Reflect.get(target, property, receiver);
      },
    };
    const rootProxy = new Proxy({ privateValue: PRIVATE_URL }, handler);
    const nestedProxy = new Proxy([PRIVATE_URL], handler);
    const errorProxy = new Proxy(new Error(PRIVATE_URL), handler);
    const capture = capturePino();

    capture.logger.info(rootProxy);
    capture.logger.warn({ nestedProxy, errorProxy }, "proxy metadata");
    capture.logger.error("proxy %s", rootProxy);

    expect(calls).toEqual({
      getPrototypeOf: 0,
      ownKeys: 0,
      getOwnPropertyDescriptor: 0,
      get: 0,
      toJSON: 0,
      customInspect: 0,
    });
    expect(capture.records()[0]?.msg).toBe("[redacted]");
    expect(capture.records()[1]).toMatchObject({
      nestedProxy: "[redacted]",
      errorProxy: "[redacted]",
    });
    expect(capture.chunks.join("")).not.toContain(PRIVATE_URL);
  });

  it("sanitizes the fully interpolated message while preserving structured fields", () => {
    const capture = capturePino();
    const error = new TypeError(`failed at ${PRIVATE_URL} with Bearer fixture-error-token`);

    capture.logger.warn(
      { safe: "kept", token: "fixture-binding-token", err: error },
      "%s%s %s%s %j",
      "Bearer ",
      "fixture-split-bearer-token",
      "https://",
      "fixture-user:fixture-pass@example.test/private?token=fixture-split-url-token",
      { nestedUrl: PRIVATE_URL, safeJson: "kept-json" },
    );

    const [record] = capture.records();
    expect(record).toMatchObject({
      safe: "kept",
      token: "[redacted]",
      err: { name: "TypeError" },
    });
    expect(record?.msg).toContain("Bearer [redacted]");
    expect(record?.msg).toContain("[redacted-url]");
    expect(record?.msg).toContain("kept-json");
    expect((record?.msg as string).length).toBeLessThanOrEqual(2_048);
    expect(Buffer.byteLength(JSON.stringify(record), "utf8")).toBeLessThanOrEqual(16 * 1_024);
    expect(capture.chunks.join("")).not.toMatch(
      /fixture-split-bearer-token|fixture-split-url-token|fixture-binding-token|fixture-error-token|fixture-user|fixture-pass|private\?/,
    );
  });

  it("preserves URL placeholders until final interpolation and then redacts the complete URL", () => {
    const capture = capturePino();

    capture.logger.warn("https://example.test/private?token=%s", "fixture-placeholder-secret");

    const [record] = capture.records();
    expect(record?.msg).toBe("[redacted-url]");
    expect(capture.chunks.join("")).not.toContain("fixture-placeholder-secret");
  });

  it("formats only sanitizer-owned data and bounds many individually valid fragments", () => {
    const capture = capturePino();
    let toStringCalls = 0;
    let toJsonCalls = 0;
    let inspectCalls = 0;
    const hostile = { safe: "kept" } as Record<PropertyKey, unknown>;
    Object.defineProperties(hostile, {
      toString: {
        value() {
          toStringCalls += 1;
          return PRIVATE_URL;
        },
      },
      toJSON: {
        value() {
          toJsonCalls += 1;
          return PRIVATE_URL;
        },
      },
      [Symbol.for("nodejs.util.inspect.custom")]: {
        value() {
          inspectCalls += 1;
          return PRIVATE_URL;
        },
      },
    });
    const fragments = Array.from({ length: 100 }, () => "x".repeat(2_048));

    capture.logger.info("hostile %s %j", hostile, hostile);
    (capture.logger as unknown as { info(...args: unknown[]): void }).info(
      "%s".repeat(fragments.length),
      ...fragments,
    );

    const records = capture.records();
    expect(records[0]?.msg).toContain("kept");
    expect(toStringCalls).toBe(0);
    expect(toJsonCalls).toBe(0);
    expect(inspectCalls).toBe(0);
    expect((records[1]?.msg as string).length).toBeLessThanOrEqual(2_048);
    expect(Buffer.byteLength(JSON.stringify(records[1]), "utf8")).toBeLessThanOrEqual(16 * 1_024);
  });

  it("sanitizes split interpolation forwarded by the integration logger", () => {
    const capture = capturePino();
    const integrationLog = createIntegrationLogger("fixture-integration", {
      log: capture.logger,
    } as never);

    integrationLog.warn(
      "%s%s",
      "Bearer ",
      "fixture-integration-token",
      new Error(`upstream ${PRIVATE_URL}`),
    );

    const [record] = capture.records();
    expect(record).toMatchObject({ integration: "fixture-integration", err: { name: "Error" } });
    expect(record?.msg).toBe("Bearer [redacted]");
    expect(capture.chunks.join("")).not.toMatch(
      /fixture-integration-token|fixture-user|fixture-pass/,
    );
  });

  it("rejects integration logger Proxy arguments before Error detection can invoke traps", () => {
    let getPrototypeOfCalls = 0;
    const proxy = new Proxy(
      { safe: "must-not-be-read" },
      {
        getPrototypeOf(target) {
          getPrototypeOfCalls += 1;
          return Reflect.getPrototypeOf(target);
        },
      },
    );
    const warn = vi.fn();
    const integrationLog = createIntegrationLogger("fixture-integration", {
      log: { warn } as never,
    } as never);

    integrationLog.warn("proxy metadata %s", proxy);

    expect(getPrototypeOfCalls).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("sanitizes child bindings before Pino reflection and protects every nested child", () => {
    const capture = captureStream();
    let getterCalls = 0;
    let toJsonCalls = 0;
    const hostile = {} as Record<string, unknown>;
    Object.defineProperty(hostile, "value", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return PRIVATE_URL;
      },
    });
    Object.defineProperty(hostile, "toJSON", {
      value() {
        toJsonCalls += 1;
        return { safeChild: PRIVATE_URL };
      },
    });
    const trapCalls = {
      getPrototypeOf: 0,
      ownKeys: 0,
      getOwnPropertyDescriptor: 0,
      get: 0,
    };
    const proxy = new Proxy(
      { safeChild: PRIVATE_URL },
      {
        getPrototypeOf(target) {
          trapCalls.getPrototypeOf += 1;
          return Reflect.getPrototypeOf(target);
        },
        ownKeys(target) {
          trapCalls.ownKeys += 1;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, property) {
          trapCalls.getOwnPropertyDescriptor += 1;
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
        get(target, property, receiver) {
          trapCalls.get += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const logger = protectPinoLogger(pino(createSafePinoOptions("info"), capture.stream));

    logger.child({ safeChild: PRIVATE_URL, hostile }).info("ordinary child");
    logger.child({ correlationId: "kept" }).child(proxy).warn("nested proxy child");

    expect(getterCalls).toBe(0);
    expect(toJsonCalls).toBe(0);
    expect(trapCalls).toEqual({
      getPrototypeOf: 0,
      ownKeys: 0,
      getOwnPropertyDescriptor: 0,
      get: 0,
    });
    expect(capture.chunks.join("")).not.toMatch(
      /fixture-user|fixture-pass|fixture-token|private\/share/,
    );
    const records = capture.chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records[0]).toMatchObject({
      safeChild: "[redacted-url]",
      hostile: { value: "[redacted]" },
    });
    expect(records[1]).toMatchObject({ correlationId: "kept", value: "[redacted]" });
  });

  it("bounds cumulative nested child metadata before Pino and at the complete-record boundary", () => {
    const capture = captureStream();
    const destination = createSafePinoRecordStream([capture.stream]);
    let logger = protectPinoLogger(pino(createSafePinoOptions("info"), destination as never)).child(
      {
        correlationId: "kept-correlation",
      },
    );
    for (let index = 0; index < 20; index += 1) {
      logger = logger.child({ [`safeField${index}`]: "x".repeat(2_048) });
    }

    logger.warn({ route: "/api/fixture" }, "bounded child metadata");

    const [record] = capture.chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const { level, time, pid, hostname, name, msg, ...metadata } = record ?? {};
    expect({ level, time, pid, hostname, name, msg }).toMatchObject({
      level: 40,
      msg: "bounded child metadata",
    });
    expect(metadata).toMatchObject({ correlationId: "kept-correlation" });
    expect(Buffer.byteLength(JSON.stringify(metadata), "utf8")).toBeLessThanOrEqual(16 * 1_024);
  });
});

describe("complete Pino record boundary", () => {
  it("frames partial and multiple lines and sends identical sanitized records to both sinks", async () => {
    const first = captureStream();
    const second = captureStream();
    const destination = createSafePinoRecordStream([first.stream, second.stream]);
    const privateMessage = JSON.stringify({
      level: 40,
      time: 123,
      name: "fixture-source",
      msg: PRIVATE_URL,
      correlationId: "kept-correlation",
    });
    const safeMessage = JSON.stringify({ level: 30, time: 124, msg: "safe second record" });

    await writeChunk(destination, privateMessage.slice(0, 37));
    await writeChunk(destination, `${privateMessage.slice(37)}\n${safeMessage}\n`);

    expect(first.chunks.join("")).toBe(second.chunks.join(""));
    expect(first.chunks.join("")).not.toMatch(
      /fixture-user|fixture-pass|fixture-token|private\/share/,
    );
    const records = first.chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toEqual([
      expect.objectContaining({
        level: 40,
        time: 123,
        name: "fixture-source",
        msg: "[redacted-url]",
        correlationId: "kept-correlation",
      }),
      expect.objectContaining({ level: 30, time: 124, msg: "safe second record" }),
    ]);
  });

  it("emits one static safe fallback for a malformed record and resumes framing", async () => {
    const capture = captureStream();
    const destination = createSafePinoRecordStream([capture.stream]);
    const malformed = `{"msg":"${PRIVATE_URL}" BROKEN}\n`;

    await writeChunk(destination, `${malformed}{"level":30,"time":125,"msg":"safe"}\n`);

    expect(capture.chunks.join("")).not.toMatch(
      /fixture-user|fixture-pass|fixture-token|private\/share/,
    );
    const records = capture.chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      level: 40,
      name: "platform",
      msg: "Log record rejected by safe boundary",
      metadata: { truncated: "[invalid-or-oversized-record]" },
    });
    expect(records[1]).toMatchObject({ level: 30, time: 125, msg: "safe" });
  });

  it("caps partial buffering, emits one fallback, discards the oversized tail, and resumes", async () => {
    const capture = captureStream();
    const destination = createSafePinoRecordStream([capture.stream]);

    await writeChunk(destination, `{"msg":"${PRIVATE_URL}${"x".repeat(70_000)}`);
    expect(capture.chunks.join("")).not.toContain(PRIVATE_URL);
    await writeChunk(destination, `"}\n{"level":30,"time":126,"msg":"safe after oversize"}\n`);

    const records = capture.chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      level: 40,
      name: "platform",
      msg: "Log record rejected by safe boundary",
      metadata: { truncated: "[invalid-or-oversized-record]" },
    });
    expect(records[1]).toMatchObject({ level: 30, time: 126, msg: "safe after oversize" });
  });
});

it("redacts administrator ceremony references and nonce material", () => {
  expect(
    JSON.stringify(
      sanitizeLogMetadata({
        challengeId: "synthetic-challenge-reference",
        nonce: "synthetic-private-nonce",
        proofs: [{ challengeId: "synthetic-second-reference" }],
      }),
    ),
  ).not.toMatch(/synthetic/);
});

describe("sanitizeLogString differential parity", () => {
  it("matches unguarded regex redaction and byte-by-byte UTF-8 truncation bit-for-bit", () => {
    const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/giu;
    const ORIGIN_RE = /(^|[\s("'])\/[^\s"'<>]*[?#][^\s"'<>]*/gu;
    const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
    const EMAIL_RE = /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
    const refSanitize = (value: string): string => {
      const cleaned = value
        .replace(/[\0\p{Surrogate}]/gu, "\ufffd")
        .replace(URL_RE, "[redacted-url]")
        .replace(ORIGIN_RE, "$1[redacted-url]")
        .replace(BEARER_RE, "Bearer [redacted]")
        .replace(EMAIL_RE, "[redacted-email]");
      let bytes = 0;
      let count = 0;
      let output = "";
      for (const ch of cleaned) {
        const chBytes = Buffer.byteLength(ch, "utf8");
        if (count >= 2_048 || bytes + chBytes > 2_048) break;
        output += ch;
        bytes += chBytes;
        count += 1;
      }
      return output;
    };

    const cases = [
      "",
      "short plain message",
      "a".repeat(682),
      "a".repeat(683),
      "a".repeat(2_048),
      "a".repeat(2_049),
      "a".repeat(3_000),
      "é".repeat(1_024),
      "é".repeat(1_025),
      "中".repeat(682),
      "中".repeat(683),
      "🚀".repeat(512),
      "🚀".repeat(513),
      `${"a".repeat(2_045)}🚀`,
      `${"a".repeat(2_046)}🚀`,
      `${"a".repeat(2_047)}🚀`,
      "prefix \0 middle \ud800 high \udc00 low \ud83d\ude80 pair suffix",
      "BEARER\tabc.def-123_+/= and bearer\nxyz and BeArEr   tok",
      "notbearer token and bearer:nospace",
      "ftp://u:p@host.test/a?b=c#d and https://x.test/p",
      "(/api/v1/items?secret=1) and '/path#frag' and \"/a/b?c=1\" and /root?k=v",
      "/plain/path/without/query",
      "contact User.Name+tag@Sub.Example.ORG now",
      `mix https://a.test/x /p?q=1 BeArEr\r\ntok a@b.co \0 \ud800 ${"ü🚀中".repeat(500)}`,
    ];

    let mismatches = 0;
    for (const sample of cases) {
      if (sanitizeLogString(sample) !== refSanitize(sample)) mismatches++;
    }
    expect(mismatches).toBe(0);
  });
});
