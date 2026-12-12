import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { StreamHttpResponse } from "@openmapx/integration-framework";
import {
  BackupTargetError,
  type SendingHttpClient,
  type SendOptions,
} from "@openmapx/integration-framework/backup-target";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOCK_SKEW_MESSAGE,
  createS3BackupTarget,
  type HostLookup,
  HTTP_ENDPOINT_MESSAGE,
  isPrivateEndpointHost,
  readS3TargetSettings,
} from "./provider.js";
import { readLifecycleRules } from "./s3-xml.js";
import { EMPTY_PAYLOAD_SHA256, multipartPartSize } from "./sigv4.js";

const ID = "0b9d6c58-63c6-4b52-9a8e-7d39d1b4f8a1";
const ACCESS_KEY = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
// Unit tests use 1 KiB parts; the 64 MiB arithmetic is pinned in sigv4.test.ts.
const PART = 1024;
const KiB = 1024;

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

function fixture<K extends string>(name: string, keys: readonly K[]): Record<K, Reply> {
  const replies = JSON.parse(
    readFileSync(new URL(`./__fixtures__/exchanges/${name}.json`, import.meta.url), "utf8"),
  ) as Partial<Record<K, Reply>>;
  for (const key of keys) {
    if (!replies[key]) throw new Error(`${name}.json has no ${key}`);
  }
  return replies as Record<K, Reply>;
}

const multipartReplies = fixture("multipart", [
  "initiate",
  "complete",
  "completeFailedInside200",
  "partFailed",
  "abort",
]);
const listingReplies = fixture("listing", ["objectsPage1", "objectsPage2", "uploads"]);
const bucketReplies = fixture("bucket-settings", [
  "versioningNever",
  "versioningEnabled",
  "versioningSuspended",
  "objectLockEnabled",
  "objectLockMissing",
  "lifecycleMissing",
  "lifecycleLegacyPrefix",
  "lifecycleAndFilter",
  "lifecycleBothExpirations",
  "notImplemented",
  "methodNotAllowed",
]);
const errorReplies = fixture("errors", [
  "accessDenied",
  "unauthorized",
  "noSuchKey",
  "noSuchUpload",
  "quotaExceeded",
  "insufficientStorage",
  "slowDown",
  "entityDeclaration",
]);

interface Exchange {
  label: string;
  method: string;
  url: URL;
  headers: Record<string, string>;
  options: Omit<SendOptions, "body" | "signal" | "headers">;
  bodyBytes: number;
  bodySha256: string;
  body: Uint8Array;
  signalAbortedOnEntry: boolean;
}

type Responder = Reply | ((exchange: Exchange) => Reply);
interface Step {
  label: string;
  reply: Responder;
}

/** An ordered list of expected requests and their recorded responses. */
class Script {
  constructor(readonly steps: Step[]) {}
  and(next: Script): Script {
    return new Script([...this.steps, ...next.steps]);
  }
}

function labelOf(method: string, url: URL): string {
  const query = url.searchParams;
  if (query.has("uploads") && method === "POST") return "POST ?uploads";
  if (query.has("partNumber")) return `${method} ?partNumber=${query.get("partNumber")}`;
  if (query.has("uploadId")) return `${method} ?uploadId`;
  if (query.has("uploads")) return `${method} ?uploads`;
  if (query.has("list-type")) return `${method} ?list-type=2`;
  for (const name of ["versioning", "object-lock", "lifecycle"]) {
    if (query.has(name)) return `${method} ?${name}`;
  }
  return method;
}

async function readAll(body: SendOptions["body"]): Promise<Uint8Array> {
  if (body === undefined) return new Uint8Array();
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      if (bytes.length) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** A recorded-exchange S3 fake implementing the host client's `send`. */
class FakeS3 {
  readonly exchanges: Exchange[] = [];
  readonly problems: string[] = [];
  private readonly steps: Step[];

  constructor(script: Script) {
    this.steps = [...script.steps];
  }

  get client(): SendingHttpClient {
    const unsupported = () => {
      throw new Error("the S3 target uses only send");
    };
    return {
      get: unsupported,
      post: unsupported,
      getResponse: unsupported,
      postResponse: unsupported,
      getBytes: unsupported,
      getText: unsupported,
      postText: unsupported,
      getStream: unsupported,
      send: (method, url, options) => this.send(method, url, options),
    };
  }

  private async send(
    method: string,
    rawUrl: string,
    options: SendOptions,
  ): Promise<StreamHttpResponse> {
    const { body, signal, headers = {}, ...rest } = options;
    const signalAbortedOnEntry = signal?.aborted ?? false;
    if (signal?.aborted) throw signal.reason;
    const url = new URL(rawUrl);
    const bytes = await readAll(body);
    const exchange: Exchange = {
      label: labelOf(method, url),
      method,
      url,
      headers,
      options: rest,
      bodyBytes: bytes.length,
      bodySha256: createHash("sha256").update(bytes).digest("hex"),
      body: bytes,
      signalAbortedOnEntry,
    };
    this.exchanges.push(exchange);
    if (headers["x-amz-content-sha256"] !== exchange.bodySha256)
      this.problems.push(`${exchange.label}: payload hash does not match the body`);
    if (!headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/"))
      this.problems.push(`${exchange.label}: unsigned request`);
    if (rest.contentLength !== undefined && rest.contentLength !== bytes.length)
      this.problems.push(`${exchange.label}: content-length differs from the body`);
    if (Object.keys(headers).some((name) => name.toLowerCase() === "host"))
      this.problems.push(`${exchange.label}: host header passed to the client`);
    const step = this.steps.shift();
    if (!step) {
      this.problems.push(`unexpected request ${exchange.label}`);
      throw new Error(`unexpected request ${exchange.label}`);
    }
    if (step.label !== exchange.label) {
      this.problems.push(`expected ${step.label}, got ${exchange.label}`);
      throw new Error(`expected ${step.label}, got ${exchange.label}`);
    }
    const reply = typeof step.reply === "function" ? step.reply(exchange) : step.reply;
    const requested = (rest.responseHeaders ?? []).map((name) => name.toLowerCase());
    const replyHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      if (requested.includes(name.toLowerCase())) replyHeaders[name.toLowerCase()] = value;
    }
    return {
      status: reply.status,
      headers: replyHeaders,
      stream: streamOf(method === "HEAD" ? "" : (reply.body ?? "")),
    };
  }

  methods(): string[] {
    return this.exchanges.map((exchange) => exchange.label);
  }

  requestedHeaders(label: string): string[] {
    const exchange = this.exchanges.find((candidate) => candidate.label === label);
    if (!exchange) throw new Error(`no ${label} request`);
    return [...(exchange.options.responseHeaders ?? [])];
  }

  at(index: number): Exchange {
    const exchange = this.exchanges.at(index);
    if (!exchange) throw new Error(`no request at ${index}`);
    return exchange;
  }

  last(): Exchange {
    return this.at(-1);
  }

  pending(): string[] {
    return this.steps.map((step) => step.label);
  }
}

const step = (label: string, reply: Responder) => new Script([{ label, reply }]);

const s3 = {
  /** `failPart` answers 500 on every attempt; `flakyPart` answers 503 once, then succeeds. */
  multipart(
    options: {
      parts?: number;
      failPart?: number;
      flakyPart?: number;
      onPart?: (n: number) => void;
    } = {},
  ): Script {
    const parts = options.parts ?? 4;
    const ok = (n: number): Reply => ({
      status: 200,
      headers: { etag: `"etag-${n}"`, "x-amz-request-id": `r${n}` },
    });
    let script = step("POST ?uploads", multipartReplies.initiate);
    for (let n = 1; n <= parts; n++) {
      if (n === options.failPart) {
        for (let attempt = 0; attempt < 3; attempt++) {
          script = script.and(step(`PUT ?partNumber=${n}`, multipartReplies.partFailed));
        }
        break;
      }
      if (n === options.flakyPart) {
        script = script.and(step(`PUT ?partNumber=${n}`, errorReplies.slowDown));
      }
      script = script.and(
        step(`PUT ?partNumber=${n}`, () => {
          options.onPart?.(n);
          return ok(n);
        }),
      );
    }
    return script;
  },
  completeAndHead(size: number): Script {
    return step("POST ?uploadId", multipartReplies.complete).and(s3.head(size));
  },
  abort(): Script {
    return step("DELETE ?uploadId", multipartReplies.abort);
  },
  head(size: number): Script {
    return step("HEAD", { status: 200, headers: { "content-length": String(size) } });
  },
  probe(): Script {
    return step("PUT", { status: 200, headers: { etag: '"probe"' } })
      .and(
        step("GET", (exchange) => {
          const written = fake.exchanges.find(
            (candidate) => candidate.method === "PUT" && candidate.url.href === exchange.url.href,
          );
          return {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
            body: new TextDecoder().decode(written?.body),
          };
        }),
      )
      .and(step("DELETE", { status: 204 }));
  },
  versioning(
    state?: "Enabled" | "Suspended" | "not-implemented" | "not-allowed" | "denied",
  ): Script {
    const reply = {
      Enabled: bucketReplies.versioningEnabled,
      Suspended: bucketReplies.versioningSuspended,
      "not-implemented": bucketReplies.notImplemented,
      "not-allowed": bucketReplies.methodNotAllowed,
      denied: errorReplies.accessDenied,
    }[state ?? "Enabled"];
    return step("GET ?versioning", state === undefined ? bucketReplies.versioningNever : reply);
  },
  versioningStatus(status: string): Script {
    return step("GET ?versioning", {
      status: 200,
      headers: { "content-type": "application/xml" },
      body: `<VersioningConfiguration><Status>${status}</Status></VersioningConfiguration>`,
    });
  },
  objectLock(state: "Enabled" | "missing" | "not-implemented" | "not-allowed"): Script {
    const reply = {
      Enabled: bucketReplies.objectLockEnabled,
      missing: bucketReplies.objectLockMissing,
      "not-implemented": bucketReplies.notImplemented,
      "not-allowed": bucketReplies.methodNotAllowed,
    }[state];
    return step("GET ?object-lock", reply);
  },
  lifecycle(
    rules: {
      prefix?: string;
      days?: number;
      status?: string;
      tag?: boolean;
      legacy?: boolean;
      noncurrentDays?: number;
      newerNoncurrentVersions?: number;
    }[],
  ): Script {
    const ruleXml = rules
      .map((rule) => {
        const prefix = `<Prefix>${rule.prefix ?? ""}</Prefix>`;
        const filter = rule.legacy
          ? prefix
          : rule.tag
            ? `<Filter><And>${prefix}<Tag><Key>keep</Key><Value>no</Value></Tag></And></Filter>`
            : `<Filter>${prefix}</Filter>`;
        const expiration =
          rule.days === undefined
            ? "<Expiration><Date>2027-01-01T00:00:00Z</Date></Expiration>"
            : `<Expiration><Days>${rule.days}</Days></Expiration>`;
        const noncurrent =
          rule.noncurrentDays === undefined
            ? ""
            : `<NoncurrentVersionExpiration><NoncurrentDays>${rule.noncurrentDays}</NoncurrentDays>${rule.newerNoncurrentVersions === undefined ? "" : `<NewerNoncurrentVersions>${rule.newerNoncurrentVersions}</NewerNoncurrentVersions>`}</NoncurrentVersionExpiration>`;
        return `<Rule><ID>r</ID>${filter}<Status>${rule.status ?? "Enabled"}</Status>${expiration}${noncurrent}</Rule>`;
      })
      .join("");
    return step("GET ?lifecycle", {
      status: 200,
      headers: { "content-type": "application/xml" },
      body: `<?xml version="1.0" encoding="UTF-8"?>\n<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${ruleXml}</LifecycleConfiguration>`,
    });
  },
  lifecycleReply(reply: Reply): Script {
    return step("GET ?lifecycle", reply);
  },
  /** The probe and the versioning and lock reads of a bucket that passes them. */
  safeBucket(): Script {
    return s3.probe().and(s3.versioning()).and(s3.objectLock("missing"));
  },
  status(status: number, body = ""): Script {
    return new Script([
      { label: "DELETE", reply: { status, headers: { "content-type": "application/xml" }, body } },
    ]);
  },
};

let fake: FakeS3;

function record(script: Script): FakeS3 {
  fake = new FakeS3(script);
  return fake;
}

/** The client of whichever fake the running test recorded last. */
const currentFake: SendingHttpClient = {
  ...new FakeS3(new Script([])).client,
  send: (method, url, options) => fake.client.send(method, url, options),
};

const publicLookup: HostLookup = async () => ["52.219.170.10"];

async function providerFor(
  config: Record<string, unknown> = {},
  options: { lookup?: HostLookup; now?: () => Date } = {},
) {
  const settings = readS3TargetSettings({
    endpoint: "https://s3.example.com",
    bucket: "backups",
    prefix: "omx",
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET,
    ...config,
  });
  const lookup = options.lookup ?? publicLookup;
  const privateEndpoint = await isPrivateEndpointHost(settings.endpoint.hostname, lookup);
  return createS3BackupTarget(
    { ...settings, privateEndpoint },
    {
      http: currentFake,
      lookup,
      now: options.now ?? (() => new Date("2026-12-01T04:23:00Z")),
      random: () => "0123456789abcdef",
      multipartThreshold: PART,
      minimumPartSize: PART,
      retryDelaysMs: [0, 0],
    },
  );
}

function zeroStream(size: number, chunk = 700): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= size) {
        controller.close();
        return;
      }
      const length = Math.min(chunk, size - sent);
      sent += length;
      controller.enqueue(new Uint8Array(length));
    },
  });
}

const signal = new AbortController().signal;

afterEach(() => {
  expect(fake?.problems ?? []).toEqual([]);
});

describe("put", () => {
  const SIZE = 3 * PART + 200;

  it("uploads in four parts, completes and reports the stored size", async () => {
    const provider = await providerFor();
    record(s3.multipart({ parts: 4 }).and(s3.completeAndHead(SIZE)));
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).resolves.toEqual({ size: SIZE });
    expect(fake.methods()).toEqual([
      "POST ?uploads",
      "PUT ?partNumber=1",
      "PUT ?partNumber=2",
      "PUT ?partNumber=3",
      "PUT ?partNumber=4",
      "POST ?uploadId",
      "HEAD",
    ]);
    expect(fake.requestedHeaders("PUT ?partNumber=1")).toEqual(expect.arrayContaining(["etag"]));
    expect(fake.requestedHeaders("HEAD")).toEqual(expect.arrayContaining(["content-length"]));
    const parts = fake.exchanges.filter((exchange) => exchange.label.startsWith("PUT ?part"));
    expect(parts.map((exchange) => exchange.bodyBytes)).toEqual([PART, PART, PART, 200]);
    for (const part of parts) {
      expect(part.url.pathname).toBe(`/omx/${ID}.b1.omxbackup`);
      expect(part.url.hostname).toBe("backups.s3.example.com");
      expect(part.url.searchParams.get("uploadId")).toBe(
        "VXBsb2FkIElEIGZvciA2aWWpbmcncyBteS1tb3ZpZS5tMnRzIHVwbG9hZA+/=",
      );
      expect(part.headers["x-amz-content-sha256"]).toBe(part.bodySha256);
      expect(part.options.timeoutMs).toBe("none");
      expect(part.options.idleTimeoutMs).toBe(5 * 60_000);
    }
    const create = fake.at(0);
    const complete = fake.at(5);
    const head = fake.at(6);
    expect(create.options.timeoutMs).toBe(60_000);
    expect(create.headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
    expect(complete.options.timeoutMs).toBe(15 * 60_000);
    expect(new TextDecoder().decode(complete.body)).toBe(
      "<CompleteMultipartUpload>" +
        [1, 2, 3, 4]
          .map(
            (n) => `<Part><PartNumber>${n}</PartNumber><ETag>&quot;etag-${n}&quot;</ETag></Part>`,
          )
          .join("") +
        "</CompleteMultipartUpload>",
    );
    expect(head.options.timeoutMs).toBe(60_000);
    expect(head.headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
  });

  it("aborts the multipart upload when a part fails", async () => {
    const provider = await providerFor();
    record(s3.multipart({ failPart: 2 }).and(s3.abort()));
    const error = await provider
      .put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackupTargetError);
    expect(error).toMatchObject({ reason: "unavailable" });
    expect(fake.last().label).toBe("DELETE ?uploadId");
    expect(fake.last().options.timeoutMs).toBe(60_000);
  });

  it("still aborts when the job's signal is aborted during part 2", async () => {
    const provider = await providerFor();
    const job = new AbortController();
    record(
      s3
        .multipart({
          parts: 2,
          onPart: (n) => {
            if (n === 2) job.abort(new Error("job cancelled"));
          },
        })
        .and(s3.abort()),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, job.signal),
    ).rejects.toThrow("job cancelled");
    expect(fake.last().label).toBe("DELETE ?uploadId");
    expect(fake.last().signalAbortedOnEntry).toBe(false);
  });

  it("never completes an upload whose stream ended early", async () => {
    const provider = await providerFor();
    record(s3.multipart({ parts: 2 }).and(s3.abort()));
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(2 * PART + 100), SIZE, signal),
    ).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.methods()).not.toContain("POST ?uploadId");
    expect(fake.methods()).not.toContain("PUT ?partNumber=3");
    expect(fake.last().label).toBe("DELETE ?uploadId");
  });

  it("never completes an upload whose stream runs long", async () => {
    const provider = await providerFor();
    record(s3.multipart({ parts: 4 }).and(s3.abort()));
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE + 1), SIZE, signal),
    ).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.methods()).not.toContain("POST ?uploadId");
  });

  it("retries an error inside a 200 completion, then aborts", async () => {
    const provider = await providerFor();
    const failed = step("POST ?uploadId", multipartReplies.completeFailedInside200);
    record(s3.multipart({ parts: 4 }).and(failed).and(failed).and(failed).and(s3.abort()));
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.methods().filter((label) => label === "POST ?uploadId")).toHaveLength(3);
    expect(fake.last().label).toBe("DELETE ?uploadId");
  });

  it("retries a part that answers 503 once, signing it again", async () => {
    let clock = Date.parse("2026-12-01T04:23:00Z");
    const tick = () => {
      clock += 1000;
      return new Date(clock);
    };
    const provider = await providerFor({}, { now: tick });
    record(s3.multipart({ parts: 4, flakyPart: 2 }).and(s3.completeAndHead(SIZE)));
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).resolves.toEqual({ size: SIZE });
    const attempts = fake.exchanges.filter((exchange) => exchange.label === "PUT ?partNumber=2");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.bodySha256).toBe(attempts[1]?.bodySha256);
    expect(attempts[0]?.headers["x-amz-date"]).not.toBe(attempts[1]?.headers["x-amz-date"]);
  });

  it("does not retry a part once the job is aborted", async () => {
    const provider = await providerFor();
    const job = new AbortController();
    record(
      step("POST ?uploads", multipartReplies.initiate)
        .and(
          step("PUT ?partNumber=1", () => {
            job.abort(new Error("job cancelled"));
            return errorReplies.slowDown;
          }),
        )
        .and(s3.abort()),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, job.signal),
    ).rejects.toThrow("job cancelled");
    expect(fake.methods()).toEqual(["POST ?uploads", "PUT ?partNumber=1", "DELETE ?uploadId"]);
  });

  it("does not retry a part refused with 403", async () => {
    const provider = await providerFor();
    record(
      step("POST ?uploads", multipartReplies.initiate)
        .and(step("PUT ?partNumber=1", errorReplies.accessDenied))
        .and(s3.abort()),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).rejects.toMatchObject({ reason: "auth" });
    expect(fake.methods()).toEqual(["POST ?uploads", "PUT ?partNumber=1", "DELETE ?uploadId"]);
  });

  it("retries the size check after a transport error", async () => {
    const provider = await providerFor();
    record(
      step("PUT", { status: 200, headers: { etag: '"x"' } })
        .and(
          step("HEAD", () => {
            throw new Error("socket hang up");
          }),
        )
        .and(s3.head(600)),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup.json`, zeroStream(600), 600, signal),
    ).resolves.toEqual({ size: 600 });
  });

  it("accepts a retried completion whose first attempt already completed", async () => {
    const provider = await providerFor();
    record(
      s3
        .multipart({ parts: 4 })
        .and(step("POST ?uploadId", multipartReplies.partFailed))
        .and(step("POST ?uploadId", errorReplies.noSuchUpload))
        .and(s3.head(SIZE))
        .and(s3.head(SIZE)),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).resolves.toEqual({ size: SIZE });
    expect(fake.methods()).not.toContain("DELETE ?uploadId");
  });

  it("re-checks an http:// endpoint before each part", async () => {
    let addresses = ["10.0.0.9"];
    const provider = await providerFor(
      { endpoint: "http://minio.example.org:9000" },
      { lookup: async () => addresses },
    );
    record(
      step("POST ?uploads", multipartReplies.initiate)
        .and(
          step("PUT ?partNumber=1", () => {
            addresses = ["52.219.170.10"];
            return { status: 200, headers: { etag: '"etag-1"' } };
          }),
        )
        .and(s3.abort()),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).rejects.toMatchObject({ reason: "unavailable", message: HTTP_ENDPOINT_MESSAGE });
    expect(fake.methods()).not.toContain("PUT ?partNumber=2");
  });

  it("fails when an http:// endpoint name stops resolving", async () => {
    let resolvable = true;
    const provider = await providerFor(
      { endpoint: "http://minio:9000" },
      {
        lookup: async () => {
          if (!resolvable) throw new Error("ENOTFOUND");
          return ["10.0.0.9"];
        },
      },
    );
    record(new Script([]));
    resolvable = false;
    await expect(provider.delete("x", signal)).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.exchanges).toEqual([]);
  });

  it("stops a stalled source when the job is aborted, and aborts the upload", async () => {
    const provider = await providerFor();
    const job = new AbortController();
    let cancelled = false;
    let delivered = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!delivered) {
          delivered = true;
          controller.enqueue(new Uint8Array(PART));
        }
        // Never enqueues again and never closes.
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    record(
      step("POST ?uploads", multipartReplies.initiate)
        .and(
          step("PUT ?partNumber=1", () => {
            setTimeout(() => job.abort(new Error("job cancelled")), 10);
            return { status: 200, headers: { etag: '"etag-1"' } };
          }),
        )
        .and(s3.abort()),
    );
    await expect(provider.put(`${ID}.b1.omxbackup`, stalled, SIZE, job.signal)).rejects.toThrow(
      "job cancelled",
    );
    expect(fake.last().label).toBe("DELETE ?uploadId");
    expect(cancelled).toBe(true);
  });

  it("aborts when a part answer carries no ETag", async () => {
    const provider = await providerFor();
    record(
      step("POST ?uploads", multipartReplies.initiate)
        .and(step("PUT ?partNumber=1", { status: 200 }))
        .and(s3.abort()),
    );
    await expect(
      provider.put(`${ID}.b1.omxbackup`, zeroStream(SIZE), SIZE, signal),
    ).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("stores a small object with one PUT signed with its hash", async () => {
    const provider = await providerFor();
    record(step("PUT", { status: 200, headers: { etag: '"x"' } }).and(s3.head(600)));
    await expect(
      provider.put(`${ID}.b1.omxbackup.json`, zeroStream(600, 64), 600, signal),
    ).resolves.toEqual({ size: 600 });
    const put = fake.at(0);
    expect(put.bodyBytes).toBe(600);
    expect(put.headers["x-amz-content-sha256"]).toBe(put.bodySha256);
    expect(put.headers["content-type"]).toBe("application/octet-stream");
    expect(put.options.contentLength).toBe(600);
    expect(put.options.timeoutMs).toBe(15 * 60_000);
  });

  it("sends no single PUT for a stream of the wrong length", async () => {
    const provider = await providerFor();
    record(new Script([]));
    await expect(
      provider.put(`${ID}.b1.omxbackup.json`, zeroStream(500), 600, signal),
    ).rejects.toMatchObject({ reason: "unavailable" });
    await expect(
      provider.put(`${ID}.b1.omxbackup.json`, zeroStream(601), 600, signal),
    ).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.exchanges).toEqual([]);
  });

  it("refuses an object name outside the target grammar", async () => {
    const provider = await providerFor();
    record(new Script([]));
    for (const name of ["../escape", "a/b", "", ".hidden"]) {
      await expect(provider.put(name, zeroStream(1), 1, signal)).rejects.toThrow(/object name/);
    }
  });
});

describe("list", () => {
  it("lists objects and open uploads under the instance prefix", async () => {
    const provider = await providerFor();
    record(
      step("GET ?list-type=2", listingReplies.objectsPage1)
        .and(step("GET ?list-type=2", listingReplies.objectsPage2))
        .and(step("GET ?uploads", listingReplies.uploads)),
    );
    await expect(provider.list(`${ID}.`, signal)).resolves.toEqual({
      objects: [
        {
          name: `${ID}.2026-12-01T04-23-00Z.omxbackup.age`,
          size: 150000000,
          lastModified: "2026-12-01T04:30:11.000Z",
        },
        {
          name: `${ID}.2026-12-01T04-23-00Z.omxbackup.json`,
          size: 812,
          lastModified: "2026-12-01T04:30:12.000Z",
        },
        {
          name: `${ID}.2026-12-02T04-23-00Z.omxbackup.json`,
          size: 790,
          lastModified: "2026-12-02T04:30:12.000Z",
        },
      ],
      uploads: [
        {
          name: `${ID}.2026-12-03T04-23-00Z.omxbackup.age`,
          uploadId: "XXBsb2FkIElEIGZvciBlbHZpbmcncyBtETWUoV",
          initiated: "2026-12-03T04:24:00.000Z",
        },
      ],
    });
    const first = fake.at(0);
    const second = fake.at(1);
    const uploads = fake.at(2);
    expect(first.url.searchParams.get("prefix")).toBe(`omx/${ID}.`);
    expect(first.url.searchParams.has("continuation-token")).toBe(false);
    expect(second.url.searchParams.get("continuation-token")).toBe("1/Ab+c==");
    expect(second.url.search).toContain("continuation-token=1%2FAb%2Bc%3D%3D");
    expect(uploads.url.searchParams.get("prefix")).toBe(`omx/${ID}.`);
    for (const exchange of fake.exchanges) {
      expect(exchange.url.pathname).toBe("/");
      expect(exchange.options.timeoutMs).toBe(60_000);
    }
  });

  it("pages open uploads with their markers", async () => {
    const provider = await providerFor({ pathStyle: true });
    const truncated = {
      ...listingReplies.uploads,
      body: String(listingReplies.uploads.body)
        .replace("<IsTruncated>false", "<IsTruncated>true")
        .replace("<NextKeyMarker></NextKeyMarker>", "<NextKeyMarker>omx/k&amp;1</NextKeyMarker>")
        .replace(
          "<NextUploadIdMarker></NextUploadIdMarker>",
          "<NextUploadIdMarker>u+1</NextUploadIdMarker>",
        ),
    };
    record(
      step("GET ?list-type=2", listingReplies.objectsPage2)
        .and(step("GET ?uploads", truncated))
        .and(step("GET ?uploads", listingReplies.uploads)),
    );
    const listed = await provider.list(`${ID}.`, signal);
    expect(listed.uploads).toHaveLength(2);
    const last = fake.last();
    expect(last.url.pathname).toBe("/backups");
    expect(last.url.searchParams.get("key-marker")).toBe("omx/k&1");
    expect(last.url.searchParams.get("upload-id-marker")).toBe("u+1");
  });
});

describe("get and delete", () => {
  it("reads one object with a 64 KiB bound", async () => {
    const provider = await providerFor();
    record(
      step("GET", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
        body: '{"format":"openmapx-backup-copy"}',
      }),
    );
    const stream = await provider.get(`${ID}.b1.omxbackup.json`, signal);
    expect(await new Response(stream).text()).toBe('{"format":"openmapx-backup-copy"}');
    expect(fake.last().options.maxBytes).toBe(64 * KiB);
    expect(fake.last().options.timeoutMs).toBe(60_000);
    expect(fake.last().headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
  });

  it("maps a missing object to not-found", async () => {
    const provider = await providerFor();
    record(step("GET", errorReplies.noSuchKey));
    await expect(provider.get(`${ID}.b1.omxbackup.json`, signal)).rejects.toMatchObject({
      reason: "not-found",
    });
  });

  it("maps 403 to auth without the secret in the message", async () => {
    const provider = await providerFor();
    record(s3.status(403, errorReplies.accessDenied.body));
    const error = await provider.delete("x", signal).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackupTargetError);
    expect((error as BackupTargetError).reason).toBe("auth");
    expect(String((error as Error).message)).not.toContain(SECRET);
    expect(String((error as Error).message)).not.toContain(ACCESS_KEY);
    expect(fake.last().options.timeoutMs).toBe(60_000);
  });

  it.each([
    ["401", errorReplies.unauthorized, "auth"],
    ["QuotaExceeded", errorReplies.quotaExceeded, "quota"],
    ["507", errorReplies.insufficientStorage, "quota"],
    ["503 SlowDown", errorReplies.slowDown, "unavailable"],
  ])("maps %s", async (_name, reply, reason) => {
    const provider = await providerFor();
    record(s3.status(reply.status, reply.body));
    await expect(provider.delete("x", signal)).rejects.toMatchObject({ reason });
  });

  it("maps a transport failure to unavailable without credentials", async () => {
    record(new Script([]));
    const failing: SendingHttpClient = {
      ...fake.client,
      send: async () => {
        throw new Error(`socket closed for ${ACCESS_KEY} ${SECRET}`);
      },
    };
    const settings = readS3TargetSettings({
      endpoint: "https://s3.example.com",
      bucket: "backups",
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET,
    });
    const target = createS3BackupTarget(
      { ...settings, privateEndpoint: false },
      { http: failing, lookup: publicLookup },
    );
    const error = (await target.delete("x", signal).catch((caught: unknown) => caught)) as Error;
    expect(error).toMatchObject({ reason: "unavailable" });
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain(ACCESS_KEY);
  });

  it("treats an upload that is already gone as aborted", async () => {
    const provider = await providerFor();
    record(step("DELETE ?uploadId", errorReplies.noSuchUpload));
    await expect(provider.abortUpload(`${ID}.b1.omxbackup`, "u1", signal)).resolves.toBe(undefined);
    expect(fake.last().url.searchParams.get("uploadId")).toBe("u1");
  });

  it("treats a 404 without a code as an upload already gone", async () => {
    const provider = await providerFor();
    record(step("DELETE ?uploadId", { status: 404 }));
    await expect(provider.abortUpload(`${ID}.b1.omxbackup`, "u1", signal)).resolves.toBe(undefined);
  });

  it("reports a missing bucket on abort instead of treating it as done", async () => {
    const provider = await providerFor();
    record(
      step("DELETE ?uploadId", {
        status: 404,
        body: "<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>",
      }),
    );
    await expect(provider.abortUpload(`${ID}.b1.omxbackup`, "u1", signal)).rejects.toMatchObject({
      reason: "not-found",
    });
  });
});

it("treats even an empty noncurrent count as a retention restriction", () => {
  const rules = readLifecycleRules(
    "<LifecycleConfiguration><Rule><NoncurrentVersionExpiration><NewerNoncurrentVersions/></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>",
  );
  expect(rules[0]?.retainsNoncurrentVersions).toBe(true);
});

describe("check", () => {
  const LOCKED = "Locked buckets keep deleted backups; use a bucket without Object Lock";
  const VERSIONED =
    "Versioned buckets keep deleted backups; add a rule that expires old versions, or use a bucket without versioning";
  const NO_RULE = "Add the expiry rule shown on the target page";
  const versionedBucket = (status: "Enabled" | "Suspended" = "Enabled") =>
    s3.probe().and(s3.versioning(status)).and(s3.objectLock("missing"));

  it.each([
    [
      "versioning and only a current-version rule",
      versionedBucket().and(s3.lifecycle([{ prefix: "omx/", days: 31 }])),
      VERSIONED,
    ],
    [
      "suspended versioning and only a current-version rule",
      versionedBucket("Suspended").and(s3.lifecycle([{ prefix: "omx/", days: 31 }])),
      VERSIONED,
    ],
    [
      "versioning with a retained noncurrent version",
      versionedBucket().and(
        s3.lifecycle([{ prefix: "omx/", days: 31, noncurrentDays: 1, newerNoncurrentVersions: 1 }]),
      ),
      VERSIONED,
    ],
    [
      "versioning and old versions kept longer than retention + 1",
      versionedBucket().and(s3.lifecycle([{ prefix: "omx/", days: 31, noncurrentDays: 32 }])),
      VERSIONED,
    ],
    [
      "versioning and a noncurrent rule for another prefix",
      versionedBucket().and(
        s3.lifecycle([
          { prefix: "omx/", days: 31 },
          { prefix: "logs/", days: 1, noncurrentDays: 1 },
        ]),
      ),
      VERSIONED,
    ],
    [
      "versioning and a lifecycle read that is not implemented",
      versionedBucket().and(s3.lifecycleReply(bucketReplies.notImplemented)),
      VERSIONED,
    ],
    [
      "versioning, a noncurrent rule but no current-version rule",
      versionedBucket().and(s3.lifecycle([{ prefix: "omx/", noncurrentDays: 1 }])),
      NO_RULE,
    ],
    ["an unknown versioning status", s3.probe().and(s3.versioningStatus("Paused")), VERSIONED],
    ["object lock", s3.probe().and(s3.versioning()).and(s3.objectLock("Enabled")), LOCKED],
    [
      "object lock in upper case",
      s3
        .probe()
        .and(s3.versioning())
        .and(
          step("GET ?object-lock", {
            status: 200,
            body: "<ObjectLockConfiguration><ObjectLockEnabled>ENABLED</ObjectLockEnabled></ObjectLockConfiguration>",
          }),
        ),
      LOCKED,
    ],
    [
      "no lifecycle configuration (404 NoSuchLifecycleConfiguration)",
      s3.safeBucket().and(s3.lifecycleReply(bucketReplies.lifecycleMissing)),
      NO_RULE,
    ],
    [
      "a rule longer than retention + 1",
      s3.safeBucket().and(s3.lifecycle([{ prefix: "omx/", days: 32 }])),
      NO_RULE,
    ],
    [
      "a disabled rule",
      s3.safeBucket().and(s3.lifecycle([{ prefix: "omx/", days: 31, status: "Disabled" }])),
      NO_RULE,
    ],
    [
      "a rule with a tag filter",
      s3.safeBucket().and(s3.lifecycle([{ prefix: "omx/", days: 31, tag: true }])),
      NO_RULE,
    ],
    [
      "a rule for another prefix",
      s3.safeBucket().and(s3.lifecycle([{ prefix: "logs/", days: 1 }])),
      NO_RULE,
    ],
    ["a rule that expires on a date", s3.safeBucket().and(s3.lifecycle([{ prefix: "" }])), NO_RULE],
    [
      "only a rule with an object-size filter in range",
      s3.safeBucket().and(
        s3.lifecycleReply({
          ...bucketReplies.lifecycleAndFilter,
          body: String(bucketReplies.lifecycleAndFilter.body).replace(
            /<Rule><ID>whole<\/ID>.*<\/Rule>/,
            "",
          ),
        }),
      ),
      NO_RULE,
    ],
  ])("refuses a bucket with %s", async (_name, setup, message) => {
    const provider = await providerFor();
    record(setup);
    const error = await provider.check(30, signal).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackupTargetError);
    expect(error).toMatchObject({ reason: "unsafe-bucket", message });
    expect(fake.pending()).toEqual([]);
  });

  it("writes, reads back and deletes a probe under the prefix", async () => {
    const provider = await providerFor();
    record(s3.safeBucket().and(s3.lifecycle([{ prefix: "", days: 31 }])));
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
    const put = fake.at(0);
    expect(put.url.pathname).toBe("/omx/.openmapx-probe-0123456789abcdef");
    expect(fake.at(1).url.pathname).toBe(put.url.pathname);
    expect(fake.at(2).url.pathname).toBe(put.url.pathname);
    expect(put.headers["x-amz-content-sha256"]).toBe(put.bodySha256);
  });

  it("treats 404 ObjectLockConfigurationNotFoundError as not locked", async () => {
    const provider = await providerFor();
    record(s3.safeBucket().and(s3.lifecycle([{ prefix: "", days: 31 }])));
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
  });

  it("passes a B2-style bucket: versioning Enabled and a rule with both expirations", async () => {
    const provider = await providerFor();
    record(versionedBucket().and(s3.lifecycleReply(bucketReplies.lifecycleBothExpirations)));
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
  });

  it("passes a versioned bucket whose two rules expire current and old versions", async () => {
    const provider = await providerFor();
    record(
      versionedBucket("Suspended").and(
        s3.lifecycle([
          { prefix: "", days: 31, noncurrentDays: 1, newerNoncurrentVersions: 1 },
          { prefix: "omx/", noncurrentDays: 31 },
        ]),
      ),
    );
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
  });

  it.each(["enabled", " ENABLED "])(
    "reads the versioning status %j case-insensitively",
    async (status) => {
      const provider = await providerFor();
      record(
        s3
          .probe()
          .and(s3.versioningStatus(status))
          .and(s3.objectLock("missing"))
          .and(s3.lifecycle([{ prefix: "omx/", days: 31 }])),
      );
      await expect(provider.check(30, signal)).rejects.toMatchObject({ message: VERSIONED });
    },
  );

  it("treats a Disabled versioning status as not versioned", async () => {
    const provider = await providerFor();
    record(
      s3
        .probe()
        .and(s3.versioningStatus("Disabled"))
        .and(s3.objectLock("missing"))
        .and(s3.lifecycle([{ prefix: "omx/", days: 31 }])),
    );
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
  });

  it.each(["not-implemented", "not-allowed"] as const)(
    "treats a versioning read that is %s as not versioned",
    async (state) => {
      const provider = await providerFor();
      record(
        s3
          .probe()
          .and(s3.versioning(state))
          .and(s3.objectLock("missing"))
          .and(s3.lifecycleReply(bucketReplies.notImplemented)),
      );
      await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "unchecked" });
    },
  );

  it("fails when the versioning read is refused with 403", async () => {
    const provider = await providerFor();
    record(s3.probe().and(s3.versioning("denied")));
    await expect(provider.check(30, signal)).rejects.toMatchObject({ reason: "auth" });
  });

  it("reports a skewed host clock as unavailable, not as a credential problem", async () => {
    const provider = await providerFor();
    record(
      step("PUT", {
        status: 403,
        body: "<Error><Code>RequestTimeTooSkewed</Code><Message>The difference between the request time and the current time is too large.</Message></Error>",
      }),
    );
    await expect(provider.check(30, signal)).rejects.toMatchObject({
      reason: "unavailable",
      message: CLOCK_SKEW_MESSAGE,
    });
  });

  it("retries a listing page that answers 503", async () => {
    const provider = await providerFor();
    record(
      step("GET ?list-type=2", errorReplies.slowDown)
        .and(step("GET ?list-type=2", listingReplies.objectsPage2))
        .and(step("GET ?uploads", listingReplies.uploads)),
    );
    const listed = await provider.list(`${ID}.`, signal);
    expect(listed.objects).toHaveLength(1);
  });

  it.each(["not-implemented", "not-allowed"] as const)(
    "treats an object lock read that is %s as not locked",
    async (state) => {
      const provider = await providerFor();
      record(
        s3
          .probe()
          .and(s3.versioning())
          .and(s3.objectLock(state))
          .and(s3.lifecycle([{ prefix: "omx/", days: 31 }])),
      );
      await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
    },
  );

  it.each([
    ["a legacy top-level prefix", bucketReplies.lifecycleLegacyPrefix],
    ["an And filter with only a prefix", bucketReplies.lifecycleAndFilter],
  ])("accepts a rule with %s", async (_name, reply) => {
    const provider = await providerFor();
    record(s3.safeBucket().and(s3.lifecycleReply(reply)));
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
  });

  it("accepts a rule whose prefix covers the configured prefix", async () => {
    const provider = await providerFor({ prefix: "omx/prod" });
    record(s3.safeBucket().and(s3.lifecycle([{ prefix: "omx/", days: 7 }])));
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "present" });
  });

  it.each([
    ["501 NotImplemented", bucketReplies.notImplemented],
    ["405 MethodNotAllowed", bucketReplies.methodNotAllowed],
  ])("passes with the rule unchecked when the lifecycle read answers %s", async (_name, reply) => {
    const provider = await providerFor();
    record(s3.safeBucket().and(s3.lifecycleReply(reply)));
    await expect(provider.check(30, signal)).resolves.toEqual({ lifecycleRule: "unchecked" });
  });

  it("fails when the probe reads back different bytes, and still deletes it", async () => {
    const provider = await providerFor();
    record(
      step("PUT", { status: 200, headers: { etag: '"p"' } })
        .and(step("GET", { status: 200, body: "something else" }))
        .and(step("DELETE", { status: 204 })),
    );
    await expect(provider.check(30, signal)).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.last().label).toBe("DELETE");
  });

  it("maps a refused probe to auth", async () => {
    const provider = await providerFor();
    record(step("PUT", errorReplies.accessDenied));
    await expect(provider.check(30, signal)).rejects.toMatchObject({ reason: "auth" });
  });

  it("refuses an XML answer that declares entities", async () => {
    const provider = await providerFor();
    record(s3.probe().and(step("GET ?versioning", errorReplies.entityDeclaration)));
    await expect(provider.check(30, signal)).rejects.toMatchObject({ reason: "unavailable" });
  });
});

describe("settings and label", () => {
  const base = {
    endpoint: "https://s3.example.com",
    bucket: "backups",
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET,
  };
  const privateLookup: HostLookup = async () => ["10.0.0.7"];

  it("labels a private endpoint without its host", async () => {
    expect((await providerFor({ endpoint: "http://10.0.0.5:9000" })).label()).toBe(
      "S3 (self-hosted storage)",
    );
    expect(
      (
        await providerFor({ endpoint: "https://nas.example.org" }, { lookup: privateLookup })
      ).label(),
    ).toBe("S3 (self-hosted storage)");
    expect(
      (
        await providerFor({ endpoint: "https://s3.example.com", providerName: "Example Storage" })
      ).label(),
    ).toBe("Example Storage");
    expect((await providerFor({ endpoint: "https://s3.example.com" })).label()).toBe(
      "S3 (s3.example.com)",
    );
  });

  it("states the prefix the expiry rule must cover", async () => {
    expect(
      (await providerFor({ endpoint: "https://s3.example.com", prefix: "omx/prod" })).prefix?.(),
    ).toBe("omx/prod/");
    expect((await providerFor({ endpoint: "https://s3.example.com", prefix: "" })).prefix?.()).toBe(
      "",
    );
  });

  it("normalises the prefix and applies defaults", () => {
    const settings = readS3TargetSettings({ ...base, prefix: "omx/prod" });
    expect(settings).toMatchObject({
      region: "us-east-1",
      prefix: "omx/prod/",
      pathStyle: false,
      providerName: null,
    });
    expect(readS3TargetSettings(base).prefix).toBe("");
    expect(readS3TargetSettings({ ...base, prefix: "omx/" }).prefix).toBe("omx/");
    expect(readS3TargetSettings({ ...base, pathStyle: "true" }).pathStyle).toBe(true);
  });

  it.each([
    [{ endpoint: "ftp://s3.example.com" }, /endpoint/],
    [{ endpoint: "https://user:pw@s3.example.com" }, /endpoint/],
    [{ endpoint: "https://s3.example.com/base" }, /endpoint/],
    [{ endpoint: undefined }, /endpoint/],
    [{ bucket: "" }, /bucket/],
    [{ bucket: "a/b" }, /bucket/],
    [{ prefix: "omx prod" }, /prefix/],
    [{ prefix: "x".repeat(201) }, /prefix/],
    [{ prefix: "omx/../other" }, /prefix/],
    [{ prefix: "/omx" }, /prefix/],
    [{ region: "us east" }, /region/],
    [{ providerName: "x".repeat(65) }, /providerName/],
    [{ providerName: "bad\u0007name" }, /providerName/],
    [{ accessKeyId: "" }, /accessKeyId/],
    [{ secretAccessKey: undefined }, /secretAccessKey/],
  ])("refuses %o", (override, message) => {
    let thrown: unknown;
    try {
      readS3TargetSettings({ ...base, ...override });
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toMatch(message);
    expect(String(thrown)).not.toContain(SECRET);
  });

  it("classifies endpoint hosts", async () => {
    const failing: HostLookup = async () => {
      throw new Error("ENOTFOUND");
    };
    expect(await isPrivateEndpointHost("10.0.0.5", failing)).toBe(true);
    expect(await isPrivateEndpointHost("127.0.0.1", failing)).toBe(true);
    expect(await isPrivateEndpointHost("[::1]", failing)).toBe(true);
    expect(await isPrivateEndpointHost("[fd00::5]", failing)).toBe(true);
    expect(await isPrivateEndpointHost("[::ffff:a00:5]", failing)).toBe(true);
    expect(await isPrivateEndpointHost("100.64.1.2", failing)).toBe(true);
    expect(await isPrivateEndpointHost("8.8.8.8", failing)).toBe(false);
    expect(await isPrivateEndpointHost("minio", privateLookup)).toBe(true);
    expect(await isPrivateEndpointHost("minio", failing)).toBe(true);
    expect(await isPrivateEndpointHost("nas.local", failing)).toBe(true);
    expect(await isPrivateEndpointHost("s3.example.com", failing)).toBe(false);
    expect(await isPrivateEndpointHost("s3.example.com", publicLookup)).toBe(false);
    expect(
      await isPrivateEndpointHost("mixed.example.com", async () => ["10.0.0.1", "52.219.170.10"]),
    ).toBe(false);
  });

  it("uses path-style addressing for a private endpoint and keeps its port", async () => {
    const provider = await providerFor({ endpoint: "http://10.0.0.5:9000" });
    record(s3.status(204));
    await provider.delete("x", signal);
    expect(fake.last().url.href).toBe("http://10.0.0.5:9000/backups/omx/x");
  });

  it("refuses to send over http:// once the endpoint resolves to a public address", async () => {
    let addresses = ["10.0.0.9"];
    const provider = await providerFor(
      { endpoint: "http://minio.example.org:9000" },
      { lookup: async () => addresses },
    );
    record(s3.status(204));
    await provider.delete("x", signal);
    addresses = ["52.219.170.10"];
    await expect(provider.delete("x", signal)).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.exchanges).toHaveLength(1);
  });

  it("keeps the part arithmetic within 9000 parts for the injected size", () => {
    expect(multipartPartSize(3 * PART + 200, PART)).toBe(PART);
  });
});
