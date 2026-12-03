import { execFileSync } from "node:child_process";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpsClient, OpsClientError, opsRequestTimeoutMs, readOpsTokenFile } from "./client";
import { OPS_MAX_HTTP_RESPONSE_BYTES, OPS_PUBLIC_ERROR_MESSAGES } from "./contract";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tokenFile(contents = Buffer.alloc(32, 7).toString("base64url")): string {
  const root = mkdtempSync(join(tmpdir(), "openmapx-ops-token-"));
  roots.push(root);
  const path = join(root, "token");
  writeFileSync(path, contents);
  return path;
}

// Existing operation tests use a negotiated v2 peer; negotiation itself is tested below.
const identity = {
  version: 1 as const,
  admittedAt: 0,
  deadlineAt: 1000,
  fingerprint: "a".repeat(64),
};
const pullResult = {
  changed: true,
  revisionId: `cfg1_${"a".repeat(43)}`,
  imageReference: "example/redis:1",
  imageId: `sha256:${"b".repeat(64)}`,
  releaseSelectionDigest: null,
};
class ProtocolTestClient extends OpsClient {
  constructor(options: ConstructorParameters<typeof OpsClient>[0]) {
    const transport = options.fetch ?? globalThis.fetch;
    super({
      ...options,
      fetch: async (url, init) => {
        if (new URL(String(url)).pathname === "/v1/protocol")
          return new Response(
            JSON.stringify({
              version: 1,
              requestId: new Headers(init?.headers).get("x-ops-request-id"),
              ok: true,
              result: { versions: [1] },
            }),
          );
        return transport(url, init);
      },
    });
  }
}

describe("ops client", () => {
  it.each(Object.entries(OPS_PUBLIC_ERROR_MESSAGES))(
    "preserves the existing canonical %s refusal class",
    async (errorClass, message) => {
      const client = new ProtocolTestClient({
        baseUrl: "http://127.0.0.1:3002",
        tokenFile: tokenFile(),
        fetch: async (_url, init) =>
          new Response(
            JSON.stringify({
              version: 1,
              requestId: JSON.parse(String(init?.body)).requestId,
              ok: false,
              error: { class: errorClass, message },
            }),
            { status: 409 },
          ),
      });
      await expect(client.execute({ kind: "docker.status" })).rejects.toMatchObject({ errorClass });
    },
  );
  it("derives synchronous transport timeouts from the per-kind execution budget", () => {
    expect(opsRequestTimeoutMs("docker.status")).toBe(15_000);
    expect(opsRequestTimeoutMs("service.logs")).toBe(15_000);
    expect(opsRequestTimeoutMs("service.logs", 7)).toBe(7);
    expect(opsRequestTimeoutMs("service.pull")).toBe(15_000);
  });
  it("reads exactly one bounded canonical file token", async () => {
    const token = Buffer.alloc(32, 3).toString("base64url");
    await expect(readOpsTokenFile(tokenFile(token))).resolves.toBe(token);
    for (const invalid of [`${token}\n`, token.slice(1), "x".repeat(1_000_000)]) {
      await expect(readOpsTokenFile(tokenFile(invalid))).rejects.toThrow(
        "Ops agent credential is unavailable",
      );
    }
  });

  it("sends a versioned, expiring envelope with the token only in Authorization", async () => {
    const token = Buffer.alloc(32, 9).toString("base64url");
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        version: 1,
        requestId: "ops1_AQEBAQEBAQEBAQEBAQEBAQEB",
        operationKey: "opk1_AQEBAQEBAQEBAQEBAQEBAQEB",
        issuedAt: "2026-08-23T18:00:00.000Z",
        expiresAt: "2026-08-23T18:00:20.000Z",
        operation: { kind: "docker.status" },
      });
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      expect(String(init?.body)).not.toContain(token);
      return new Response(
        JSON.stringify({
          version: 1,
          requestId: body.requestId,
          ok: true,
          result: {
            execution: "sync",
            kind: "docker.status",
            value: { reachable: true, version: "29.0.0" },
          },
        }),
        { status: 200 },
      );
    });
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(token),
      fetch,
      now: () => new Date("2026-08-23T18:00:00.000Z"),
      randomBytes: () => Buffer.alloc(18, 1),
    });

    await expect(client.execute({ kind: "docker.status" })).resolves.toEqual({
      execution: "sync",
      kind: "docker.status",
      value: { reachable: true, version: "29.0.0" },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "reads a host-update refusal by its class and never repeats the agent's text (canonical: %s)",
    async (canonical) => {
      const client = new ProtocolTestClient({
        baseUrl: "http://openmapx-ops-agent:4300",
        tokenFile: tokenFile(),
        fetch: async (_url, init) =>
          new Response(
            JSON.stringify({
              version: 1,
              requestId: JSON.parse(String(init?.body)).requestId,
              ok: false,
              error: {
                class: "host_update_required",
                message: canonical
                  ? OPS_PUBLIC_ERROR_MESSAGES.host_update_required
                  : "secret raw stderr",
              },
            }),
            { status: 409 },
          ),
      });
      await expect(
        client.execute(
          { kind: "release.clear", releaseId: "release-123" },
          { operationKey: "opk1_hostUpdateRequired" },
        ),
      ).rejects.toMatchObject({
        errorClass: "host_update_required",
        message: "Ops agent request failed",
      });
    },
  );

  it("bounds response bodies and never includes token, file path, URL, or remote body in errors", async () => {
    const token = Buffer.alloc(32, 11).toString("base64url");
    const path = tokenFile(token);
    const secretBody = `remote docker stderr ${token}`.repeat(100);
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: path,
      maxResponseBytes: 256,
      fetch: async () => new Response(secretBody, { status: 500 }),
    });

    const error = await client.execute({ kind: "docker.status" }).catch((cause) => cause);
    expect(error).toBeInstanceOf(OpsClientError);
    expect(String(error)).toBe("OpsClientError: Ops agent request failed");
    for (const secret of [token, path, "ops-agent:4300", secretBody]) {
      expect(String(error)).not.toContain(secret);
    }
  });

  it("aborts a request at the configured time limit", async () => {
    const fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch,
      requestTimeoutMs: 5,
    });
    await expect(client.execute({ kind: "docker.status" })).rejects.toMatchObject({
      name: "OpsClientError",
      errorClass: "timeout",
    });
  });

  it("rejects non-private destinations without echoing the URL", () => {
    for (const baseUrl of [
      "http://evil.example/steal?token=x",
      "https://evil.example",
      // The bare service ID can name another project's agent on a shared network.
      "http://ops-agent:4300",
    ]) {
      expect(() => new ProtocolTestClient({ baseUrl, tokenFile: tokenFile() })).toThrow(
        "Invalid ops agent destination",
      );
    }
  });

  it("opens token files no-follow/nonblocking and rejects links and special files without hanging", async () => {
    const token = Buffer.alloc(32, 13).toString("base64url");
    const root = mkdtempSync(join(tmpdir(), "openmapx-ops-token-special-"));
    roots.push(root);
    const target = join(root, "target");
    writeFileSync(target, token);
    const symlink = join(root, "symlink");
    const symlinkTarget = join(root, "symlink-target");
    writeFileSync(symlinkTarget, token);
    symlinkSync(symlinkTarget, symlink);
    const hardlink = join(root, "hardlink");
    linkSync(target, hardlink);
    const fifo = join(root, "fifo");
    execFileSync("mkfifo", [fifo]);

    for (const path of [symlink, hardlink, fifo, "/dev/null"]) {
      await expect(
        Promise.race([
          readOpsTokenFile(path),
          new Promise((_resolve, reject) => setTimeout(() => reject(new Error("hung")), 250)),
        ]),
      ).rejects.toThrow("Ops agent credential is unavailable");
    }
  });

  it("caps timeout/body options and rejects a result that does not match the requested kind", async () => {
    for (const options of [
      { requestTimeoutMs: 0 },
      { requestTimeoutMs: 30 * 60_000 + 1 },
      { maxResponseBytes: 0 },
      { maxResponseBytes: OPS_MAX_HTTP_RESPONSE_BYTES + 1 },
      { maxResponseBytes: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        () =>
          new ProtocolTestClient({
            baseUrl: "http://openmapx-ops-agent:4300",
            tokenFile: tokenFile(),
            ...options,
          }),
      ).toThrow("Invalid ops client limits");
    }
    expect(
      () =>
        new ProtocolTestClient({
          baseUrl: "http://openmapx-ops-agent:4300",
          tokenFile: tokenFile(),
          maxResponseBytes: OPS_MAX_HTTP_RESPONSE_BYTES,
        }),
    ).not.toThrow();
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      randomBytes: () => Buffer.alloc(18, 4),
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { requestId: string };
        return new Response(
          JSON.stringify({
            version: 1,
            requestId: body.requestId,
            ok: true,
            result: { execution: "sync", kind: "docker.status", value: { changed: true } },
          }),
        );
      },
    });
    await expect(client.execute({ kind: "docker.status" })).rejects.toMatchObject({
      errorClass: "runtime",
    });
  });

  it("reads a synchronous answer with keys a later agent added as the answer without them", async () => {
    const later = "addedByALaterRelease";
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (_input, init) =>
        new Response(
          JSON.stringify({
            version: 1,
            requestId: JSON.parse(String(init?.body)).requestId,
            ok: true,
            result: {
              execution: "sync",
              kind: "docker.status",
              value: { reachable: true, version: "29.0.0", [later]: 1 },
              [later]: { anything: true },
            },
          }),
        ),
    });
    await expect(client.execute({ kind: "docker.status" })).resolves.toEqual({
      execution: "sync",
      kind: "docker.status",
      value: { reachable: true, version: "29.0.0" },
    });
  });

  it("requires an observable reusable operation key before an async request is sent", async () => {
    const requests: Array<{ operationKey: string; requestId: string }> = [];
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        operationKey: string;
        requestId: string;
      };
      requests.push(body);
      return new Response(
        JSON.stringify({
          version: 1,
          requestId: body.requestId,
          ok: true,
          result: {
            version: 1,
            admittedAt: 0,
            deadlineAt: 1000,
            fingerprint: "a".repeat(64),
            execution: "async",
            operationId: "job1_reusableOperation1",
            operationKey: body.operationKey,
            kind: "service.pull",
            state: "running",
          },
        }),
        { status: 202 },
      );
    });
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      randomBytes: () => Buffer.alloc(18, 8),
      fetch,
    });

    await expect(
      client.execute({
        kind: "service.pull",
        serviceId: "redis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      }),
    ).rejects.toThrow("Async operation key is required");
    expect(fetch).not.toHaveBeenCalled();

    const operationKey = client.createOperationKey();
    await client.execute(
      {
        kind: "service.pull",
        serviceId: "redis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      { operationKey },
    );
    await client.execute(
      {
        kind: "service.pull",
        serviceId: "redis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      { operationKey },
    );
    expect(requests.map((request) => request.operationKey)).toEqual([operationKey, operationKey]);
  });

  it("sends owner-authenticated cancellation and validates the exact operation identity", async () => {
    const operationId = "job1_cancelOperation000";
    const token = Buffer.alloc(32, 17).toString("base64url");
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`http://openmapx-ops-agent:4300/v1/operations/${operationId}`);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      const requestId = new Headers(init?.headers).get("x-ops-request-id");
      return new Response(
        JSON.stringify({
          version: 1,
          requestId,
          ok: true,
          result: {
            ...identity,
            operationId,
            operationKey: "opk1_cancelOperation000",
            kind: "service.logs.follow",
            resourceId: "redis",
            state: "termination_pending",
            submittedAt: "2026-08-23T18:00:00.000Z",
            updatedAt: "2026-08-23T18:00:01.000Z",
          },
        }),
      );
    });
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(token),
      fetch,
      randomBytes: () => Buffer.alloc(18, 6),
    });
    await expect(client.cancel(operationId)).resolves.toMatchObject({
      operationId,
      state: "termination_pending",
    });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "DELETE"]);
  });

  it("looks up an owner-bound admission by the exact reusable operation key", async () => {
    const operationKey = "opk1_lookupOperation0000";
    const operationId = "job1_lookupOperation0000";
    const operation = {
      kind: "service.logs.follow",
      serviceId: "redis",
      tail: 20,
      maxDurationSeconds: 900,
    } as const;
    const fingerprints: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(
        `http://openmapx-ops-agent:4300/v1/operation-keys/${operationKey}`,
      );
      const fingerprint = new Headers(init?.headers).get("x-ops-body-fingerprint");
      expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(new Headers(init?.headers).get("x-ops-protocol-version")).toBe("1");
      fingerprints.push(fingerprint as string);
      const requestId = new Headers(init?.headers).get("x-ops-request-id");
      return new Response(
        JSON.stringify({
          version: 1,
          requestId,
          ok: true,
          result: {
            ...identity,
            operationId,
            operationKey,
            kind: "service.logs.follow",
            resourceId: "redis",
            state: "running",
            submittedAt: "2026-08-23T18:00:00.000Z",
            updatedAt: "2026-08-23T18:00:01.000Z",
          },
        }),
      );
    });
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch,
      randomBytes: () => Buffer.alloc(18, 8),
    });
    await expect(client.lookup(operation, operationKey)).resolves.toMatchObject({
      operationId,
      operationKey,
      kind: "service.logs.follow",
      state: "running",
    });
    await client.lookup({ ...operation, tail: 21 }, operationKey);
    expect(fingerprints[0]).not.toBe(fingerprints[1]);
  });

  it("preserves caller AbortError for an in-flight event request", async () => {
    const controller = new AbortController();
    let requested = false;
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      requestTimeoutMs: 500,
      fetch: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          requested = true;
          if (init?.signal?.aborted) {
            reject(init.signal.reason);
            return;
          }
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    });
    const pending = client
      .events("job1_abortEvents00000", { signal: controller.signal })
      .catch((error) => error);
    await vi.waitFor(() => expect(requested).toBe(true));
    controller.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
  });

  it("carries caller AbortSignal through admission and retained status requests", async () => {
    const signals: AbortSignal[] = [];
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      requestTimeoutMs: 500,
      fetch: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (!init?.signal) throw new Error("missing signal");
          signals.push(init.signal);
          init.signal.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    });
    const admissionAbort = new AbortController();
    const admission = client.execute(
      {
        kind: "service.pull",
        serviceId: "redis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      { operationKey: "opk1_signalAdmission000", signal: admissionAbort.signal },
    );
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    admissionAbort.abort();
    await expect(admission).rejects.toMatchObject({ name: "AbortError" });

    const statusAbort = new AbortController();
    const status = client.status("service.pull", "job1_signalStatus0000", {
      signal: statusAbort.signal,
    });
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    statusAbort.abort();
    await expect(status).rejects.toMatchObject({ name: "AbortError" });
  });

  it("parses every retained async admission state without coercion", async () => {
    const states = [
      "queued",
      "running",
      "termination_pending",
      "succeeded",
      "failed",
      "timed_out",
    ] as const;
    let index = 0;
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      randomBytes: () => Buffer.alloc(18, 12),
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          requestId: string;
          operationKey: string;
        };
        return new Response(
          JSON.stringify({
            version: 1,
            requestId: body.requestId,
            ok: true,
            result: {
              version: 1,
              admittedAt: 0,
              deadlineAt: 1000,
              fingerprint: "a".repeat(64),
              execution: "async",
              operationId: `job1_retainedClient${index}00`,
              operationKey: body.operationKey,
              kind: "service.pull",
              state: states[index++],
            },
          }),
          { status: 202 },
        );
      },
    });
    for (const [stateIndex, state] of states.entries()) {
      await expect(
        client.execute(
          {
            kind: "service.pull",
            serviceId: "redis",
            expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          },
          { operationKey: `opk1_retainedClient${stateIndex}00` },
        ),
      ).resolves.toMatchObject({ state });
    }
  });

  it("strictly parses typed retained status and bounded event pages", async () => {
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      randomBytes: () => Buffer.alloc(18, 9),
      fetch: async (input, init) => {
        const requestId = new Headers(init?.headers).get("x-ops-request-id");
        const url = String(input);
        const result = url.endsWith("/events?after=0&limit=10")
          ? {
              version: 1,
              operationId: "job1_retainedOperation0",
              nextCursor: 1,
              terminal: false,
              truncated: false,
              events: [{ cursor: 1, type: "state", state: "running" }],
            }
          : {
              ...identity,
              operationId: "job1_retainedOperation0",
              operationKey: "opk1_retainedOperation0",
              kind: "service.pull",
              resourceId: "redis",
              state: "succeeded",
              submittedAt: "2026-08-23T18:00:00.000Z",
              updatedAt: "2026-08-23T18:00:01.000Z",
              result: pullResult,
            };
        return new Response(JSON.stringify({ version: 1, requestId, ok: true, result }));
      },
    });

    await expect(client.status("service.pull", "job1_retainedOperation0")).resolves.toMatchObject({
      kind: "service.pull",
      state: "succeeded",
      result: pullResult,
    });
    await expect(
      client.events("job1_retainedOperation0", { after: 0, limit: 10 }),
    ).resolves.toMatchObject({
      nextCursor: 1,
      events: [{ type: "state", state: "running" }],
    });
    await expect(client.status("docker.status", "job1_retainedOperation0")).rejects.toMatchObject({
      errorClass: "runtime",
    });
  });

  it.each([
    [
      "other_release",
      { outcome: "not_committed", summary: { reason: "busy", cleanupFailed: false } },
      true,
    ],
    ["other_release", { outcome: "committed", summary: {} }, false],
    [
      "conflict",
      { outcome: "not_committed", summary: { reason: "busy", cleanupFailed: false } },
      false,
    ],
  ])(
    "reads the settlement of a %s refusal only in its own shape",
    async (errorClass, settlement, read) => {
      const client = new ProtocolTestClient({
        baseUrl: "http://openmapx-ops-agent:4300",
        tokenFile: tokenFile(),
        fetch: async (_input, init) =>
          new Response(
            JSON.stringify({
              version: 1,
              requestId: new Headers(init?.headers).get("x-ops-request-id"),
              ok: false,
              error: {
                class: errorClass,
                message: OPS_PUBLIC_ERROR_MESSAGES[errorClass as "other_release"],
                settlement,
              },
            }),
            { status: 409 },
          ),
      });
      await expect(client.status("vault.apply", "job1_retainedOperation0")).rejects.toMatchObject(
        read ? { errorClass, settlement } : { errorClass: "runtime" },
      );
    },
  );

  it("reads an answer envelope that carries a key a later agent added", async () => {
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (_input, init) =>
        new Response(
          JSON.stringify({
            version: 1,
            requestId: new Headers(init?.headers).get("x-ops-request-id"),
            ok: true,
            serverTime: "2026-12-03T10:00:00.000Z",
            result: {
              ...identity,
              operationId: "job1_retainedOperation0",
              operationKey: "opk1_retainedOperation0",
              kind: "service.pull",
              resourceId: "redis",
              state: "succeeded",
              submittedAt: "2026-08-23T18:00:00.000Z",
              updatedAt: "2026-08-23T18:00:01.000Z",
              result: pullResult,
            },
          }),
        ),
    });
    await expect(client.status("service.pull", "job1_retainedOperation0")).resolves.toMatchObject({
      state: "succeeded",
      result: pullResult,
    });
  });

  it("still refuses an answer envelope whose known keys contradict each other", async () => {
    for (const envelope of [
      { ok: true },
      { ok: true, result: {}, error: { class: "busy", message: OPS_PUBLIC_ERROR_MESSAGES.busy } },
      { ok: false },
      { ok: false, result: {}, error: { class: "busy", message: OPS_PUBLIC_ERROR_MESSAGES.busy } },
    ]) {
      const client = new ProtocolTestClient({
        baseUrl: "http://openmapx-ops-agent:4300",
        tokenFile: tokenFile(),
        fetch: async (_input, init) =>
          new Response(
            JSON.stringify({
              version: 1,
              requestId: new Headers(init?.headers).get("x-ops-request-id"),
              ...envelope,
            }),
            { status: 409 },
          ),
      });
      await expect(
        client.status("service.pull", "job1_retainedOperation0"),
        JSON.stringify(envelope),
      ).rejects.toMatchObject({ errorClass: "runtime" });
    }
  });

  it("reads a refusal whose envelope and error object carry keys a later agent added", async () => {
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (_input, init) =>
        new Response(
          JSON.stringify({
            version: 1,
            requestId: new Headers(init?.headers).get("x-ops-request-id"),
            ok: false,
            traceId: "abc",
            error: { class: "busy", message: OPS_PUBLIC_ERROR_MESSAGES.busy, retryAfterMs: 500 },
          }),
          { status: 409 },
        ),
    });
    const error = await client
      .status("service.pull", "job1_retainedOperation0")
      .catch((caught) => caught);
    expect(error).toMatchObject({ errorClass: "busy" });
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  it("keeps the class of a refusal whose message a later agent worded differently", async () => {
    for (const errorClass of ["not_found", "busy", "recovery_required"] as const) {
      const client = new ProtocolTestClient({
        baseUrl: "http://openmapx-ops-agent:4300",
        tokenFile: tokenFile(),
        fetch: async (_input, init) =>
          new Response(
            JSON.stringify({
              version: 1,
              requestId: new Headers(init?.headers).get("x-ops-request-id"),
              ok: false,
              error: { class: errorClass, message: "Worded differently by a later release." },
            }),
            { status: 409 },
          ),
      });
      const error = await client
        .status("service.pull", "job1_retainedOperation0")
        .catch((caught) => caught);
      expect(error).toMatchObject({ errorClass });
      // The text shown is this release's own for the class, never the agent's.
      expect(String((error as Error).message)).not.toContain("Worded differently");
    }
  });

  it("still reads a refusal of an unknown class as a runtime failure", async () => {
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (_input, init) =>
        new Response(
          JSON.stringify({
            version: 1,
            requestId: new Headers(init?.headers).get("x-ops-request-id"),
            ok: false,
            error: { class: "rate_limited", message: "Too many requests" },
          }),
          { status: 429 },
        ),
    });
    await expect(client.status("service.pull", "job1_retainedOperation0")).rejects.toMatchObject({
      errorClass: "runtime",
    });
  });

  it("reads the settlement of a refusal whose error object carries a key a later agent added", async () => {
    const settlement = {
      outcome: "not_committed",
      summary: { reason: "busy", cleanupFailed: false },
    };
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (_input, init) =>
        new Response(
          JSON.stringify({
            version: 1,
            requestId: new Headers(init?.headers).get("x-ops-request-id"),
            ok: false,
            error: {
              class: "other_release",
              message: OPS_PUBLIC_ERROR_MESSAGES.other_release,
              settlement,
              recordedBy: "a later release",
            },
          }),
          { status: 409 },
        ),
    });
    await expect(client.status("vault.apply", "job1_retainedOperation0")).rejects.toMatchObject({
      errorClass: "other_release",
      settlement,
    });
  });

  it("still refuses a conflict refusal that carries a settlement beside a key a later agent added", async () => {
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (_input, init) =>
        new Response(
          JSON.stringify({
            version: 1,
            requestId: new Headers(init?.headers).get("x-ops-request-id"),
            ok: false,
            error: {
              class: "conflict",
              message: OPS_PUBLIC_ERROR_MESSAGES.conflict,
              settlement: {
                outcome: "not_committed",
                summary: { reason: "busy", cleanupFailed: false },
              },
              traceId: "abc",
            },
          }),
          { status: 409 },
        ),
    });
    await expect(client.status("vault.apply", "job1_retainedOperation0")).rejects.toMatchObject({
      errorClass: "runtime",
    });
  });

  it("rejects retained responses for another operation and incoherent event cursors", async () => {
    let eventId = "job1_anotherOperation00",
      nextCursor = 3;
    const client = new ProtocolTestClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      randomBytes: () => Buffer.alloc(18, 10),
      fetch: async (input, init) => {
        const requestId = new Headers(init?.headers).get("x-ops-request-id");
        const result = String(input).includes("/events?")
          ? {
              version: 1,
              operationId: eventId,
              nextCursor,
              terminal: false,
              truncated: false,
              events: [{ cursor: 3, type: "state", state: "running" }],
            }
          : {
              ...identity,
              operationId: "job1_anotherOperation00",
              operationKey: "opk1_retainedOperation0",
              kind: "service.pull",
              resourceId: "redis",
              state: "running",
              submittedAt: "2026-08-23T18:00:00.000Z",
              updatedAt: "2026-08-23T18:00:01.000Z",
            };
        return new Response(JSON.stringify({ version: 1, requestId, ok: true, result }));
      },
    });
    await expect(client.status("service.pull", "job1_retainedOperation0")).rejects.toMatchObject({
      errorClass: "runtime",
    });
    await expect(
      client.events("job1_retainedOperation0", { after: 2, limit: 10 }),
    ).rejects.toMatchObject({ errorClass: "runtime" });
    eventId = "job1_retainedOperation0";
    nextCursor = 4;
    await expect(
      client.events("job1_retainedOperation0", { after: 2, limit: 10 }),
    ).rejects.toMatchObject({ errorClass: "runtime" });
  });
});

it("refuses an agent of another protocol version before any mutation admission", async () => {
  let posts = 0;
  const client = new OpsClient({
    baseUrl: "http://openmapx-ops-agent:4300",
    tokenFile: tokenFile(),
    fetch: async (_url, init) => {
      if (init?.method !== "POST")
        return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
      posts++;
      const body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          version: 1,
          requestId: body.requestId,
          ok: true,
          result: {
            execution: "async",
            operationId: "job1_abcdefghijklmnop",
            operationKey: body.operationKey,
            kind: "service.build",
            state: "running",
          },
        }),
        { status: 202 },
      );
    },
  });
  const error = await client
    .execute(
      { kind: "service.build", serviceId: "osrm" },
      { operationKey: "opk1_abcdefghijklmnop" },
    )
    .catch((error) => error);
  expect(posts).toBe(0);
  expect(error).toMatchObject({ name: "OpsProtocolUpgradeRequiredError" });
});

describe("the protocol handshake with an agent of a later release", () => {
  function clientOffering(offer: unknown) {
    const versions: unknown[] = [];
    const client = new OpsClient({
      baseUrl: "http://openmapx-ops-agent:4300",
      tokenFile: tokenFile(),
      fetch: async (url, init) => {
        const requestId = new Headers(init?.headers).get("x-ops-request-id");
        if (new URL(String(url)).pathname === "/v1/protocol")
          return new Response(
            JSON.stringify({ version: 1, requestId, ok: true, result: offer, agentRelease: "x" }),
          );
        versions.push(JSON.parse(String(init?.body)).version);
        return new Response(
          JSON.stringify({
            version: 1,
            requestId: JSON.parse(String(init?.body)).requestId,
            ok: false,
            error: { class: "not_found", message: OPS_PUBLIC_ERROR_MESSAGES.not_found },
          }),
          { status: 404 },
        );
      },
    });
    return { client, versions };
  }

  it.each([
    ["several versions, one of them this release's", { versions: [1, 2] }],
    ["a key this release does not know", { versions: [1], agentRelease: "2027.1.0" }],
  ])("accepts an offer of %s and speaks this release's version", async (_name, offer) => {
    const { client, versions } = clientOffering(offer);
    await expect(client.execute({ kind: "docker.status" })).rejects.toMatchObject({
      name: "OpsClientError",
      errorClass: "not_found",
    });
    expect(versions).toEqual([1]);
  });

  it.each([
    ["only a later version", { versions: [2] }],
    ["no version", { versions: [] }],
    ["versions that are not integers", { versions: ["1"] }],
    ["no versions list", { agentRelease: "2027.1.0" }],
  ])("still refuses an offer of %s as needing a host update", async (_name, offer) => {
    const { client, versions } = clientOffering(offer);
    await expect(client.execute({ kind: "docker.status" })).rejects.toMatchObject({
      name: "OpsProtocolUpgradeRequiredError",
    });
    expect(versions).toEqual([]);
  });
});

it("reports an agent that does not answer as unreachable, not as one needing an update", async () => {
  let posts = 0;
  const client = new OpsClient({
    baseUrl: "http://openmapx-ops-agent:4300",
    tokenFile: tokenFile(),
    fetch: async (_url, init) => {
      if (init?.method === "POST") posts++;
      throw new TypeError("fetch failed");
    },
  });
  const error = await client
    .execute(
      { kind: "service.build", serviceId: "osrm" },
      { operationKey: "opk1_abcdefghijklmnop" },
    )
    .catch((error) => error);
  expect(posts).toBe(0);
  expect(error).toMatchObject({ name: "OpsClientError", errorClass: "runtime" });
});
