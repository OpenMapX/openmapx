import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OpsOperation,
  type OpsResultFor,
  parseOpsResult,
  withBackupStream,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptStream } from "../../../../packages/core/src/services/backup-encryption";
import { testExecution } from "../__fixtures__/execution";
import { createAdministrativeRuntime } from "../administrative-runtime";
import {
  BACKUP_DELETE_CLAIM_WAIT_MS,
  BACKUP_STREAM_UNREAD_TTL_MS,
  BackupClaims,
} from "../backup-claims";
import {
  createUnavailableRuntime,
  dispatchOpsOperation,
  type OpsExecutionFailure,
  OpsNotWiredError,
} from "../runtime";
import { registerBackupStreamRoutes } from "./routes";
import { BackupStreams } from "./store";

const apiToken = Buffer.alloc(32, 3).toString("base64url");
const identityFile = join(
  import.meta.dirname,
  "../../../../packages/core/src/services/__tests__/fixtures/portable/fixture-identity.txt",
);
const R1 = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
const DUMP = "postgis__openmapx-pgdata.dump";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const temporaryRoots: string[] = [];
let rootDir: string;
let claims: BackupClaims;
let streams: BackupStreams;
let runtime: ReturnType<typeof createUnavailableRuntime>;
let app: FastifyInstance;

const infra = () => join(rootDir, "infra", "docker");
const backupDir = (name: string) => join(infra(), "backups", name);

/** A format 1 backup with one database dump of `dumpBytes` and one component of a later kind. */
function writeBackup(name: string, options: { scope?: string; dumpBytes?: Buffer } = {}): void {
  const directory = backupDir(name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dump = options.dumpBytes ?? Buffer.from("PGDMP portable test dump\n".repeat(40));
  const foreign = Buffer.from("a component of a kind a later release writes\n");
  writeFileSync(join(directory, DUMP), dump, { mode: 0o600 });
  writeFileSync(join(directory, "future__state.bin"), foreign, { mode: 0o600 });
  writeFileSync(
    join(directory, "manifest.json"),
    `${JSON.stringify(
      {
        formatVersion: 1,
        instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
        name,
        createdAt: "2026-12-01T04:00:00.000Z",
        expiresAt: "2026-12-31T04:00:00.000Z",
        scope: options.scope ?? "instance",
        labels: { "openmapx.purpose": "manual" },
        release: null,
        databaseMigration: null,
        keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
        services: [{ id: "postgis", version: "1.0.0" }],
        components: [
          {
            kind: "database",
            service: "postgis",
            volume: "openmapx-pgdata",
            file: DUMP,
            sizeBytes: dump.length,
            sha256: sha256(dump),
            postgresUser: "postgres",
            postgresDb: "openmapx",
          },
          {
            kind: "future-kind",
            file: "future__state.bin",
            sizeBytes: foreign.length,
            sha256: sha256(foreign),
          },
        ],
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

/** Changes the component's bytes and keeps its size, so only its digest tells. */
function corruptComponent(name: string, file: string): void {
  const path = join(backupDir(name), file);
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
  writeFileSync(path, bytes);
}

function context() {
  return {
    execution: testExecution(),
    signal: new AbortController().signal,
    emitLog: vi.fn(),
    claim: {
      fingerprint: "f".repeat(64),
      operation: { kind: "backup.export.open" } as never,
      source: "registry" as const,
      capability: { revisionId: "registry-v1", values: {} },
    },
  };
}

function open(backupId = "b1"): Promise<OpsResultFor<"backup.export.open">> {
  return dispatchOpsOperation(
    runtime,
    { kind: "backup.export.open", backupId } as Extract<
      OpsOperation,
      { kind: "backup.export.open" }
    >,
    context(),
  );
}

const auth = (capability: string, token = apiToken) => ({
  authorization: `Bearer ${token}`,
  "x-openmapx-backup-capability": capability,
});

function setHostKeys(keys: string) {
  writeFileSync(join(infra(), ".env"), "BACKUP_RECIPIENTS=" + keys + "\n", { mode: 0o600 });
}

beforeEach(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "openmapx-backup-streams-"));
  temporaryRoots.push(rootDir);
  mkdirSync(join(infra(), "backups"), { recursive: true, mode: 0o700 });
  setHostKeys(R1);
  claims = new BackupClaims();
  streams = new BackupStreams({ apiToken, claims });
  runtime = createUnavailableRuntime();
  createAdministrativeRuntime(runtime, {
    rootDir,
    backupClaims: claims,
    backupStreams: streams,
    runFixedCli: vi.fn(),
  });
  app = Fastify({ logger: false });
  registerBackupStreamRoutes(app, { streams, apiToken });
  await app.ready();
  writeBackup("b1");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await app.close();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })));
});

describe("backup export stream", () => {
  it("streams the exact predicted bytes once and returns the manifest digest", async () => {
    const opened = await open();
    expect(opened.manifestSha256).toBe(
      sha256(readFileSync(join(backupDir("b1"), "manifest.json"))),
    );
    expect(opened.manifest).toMatchObject({ name: "b1", scope: "instance" });
    expect(opened).toMatchObject({ encrypted: true, recipients: [R1] });
    expect(claims.isClaimed("b1")).toBe(true);
    const first = await app.inject({
      method: "GET",
      url: `/v1/backup-streams/${opened.streamId}`,
      headers: auth(opened.capability),
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toBe("application/octet-stream");
    expect(first.headers["content-length"]).toBe(String(opened.contentLength));
    expect(first.rawPayload.length).toBe(opened.contentLength);
    // The file is the portable form of the backup, manifest first.
    const extracted = join(rootDir, "extracted");
    await coreServices.extractPortable(
      await decryptStream(
        new Response(new Uint8Array(first.rawPayload)).body as ReadableStream<Uint8Array>,
        readFileSync(identityFile, "utf8"),
      ),
      extracted,
    );
    expect(readFileSync(join(extracted, DUMP))).toEqual(readFileSync(join(backupDir("b1"), DUMP)));
    expect(claims.isClaimed("b1")).toBe(false);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/backup-streams/${opened.streamId}`,
          headers: auth(opened.capability),
        })
      ).statusCode,
    ).toBe(410);
  });

  it("refuses a capability for another stream", async () => {
    const opened = await open();
    const other = await open();
    const refused = await app.inject({
      method: "GET",
      url: `/v1/backup-streams/${opened.streamId}`,
      headers: auth(other.capability),
    });
    expect(refused.statusCode).toBe(403);
    // Neither stream was read.
    expect(streams.size).toBe(2);
  });

  it("refuses a request without the API token", async () => {
    const opened = await open();
    for (const headers of [
      auth(opened.capability, Buffer.alloc(32, 4).toString("base64url")),
      { "x-openmapx-backup-capability": opened.capability },
    ])
      expect(
        (await app.inject({ method: "GET", url: `/v1/backup-streams/${opened.streamId}`, headers }))
          .statusCode,
      ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/backup-streams/${opened.streamId}`,
          headers: { authorization: `Bearer ${apiToken}` },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("ends the claim ten minutes after open without a reader", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opened = await open();
    vi.advanceTimersByTime(BACKUP_STREAM_UNREAD_TTL_MS - 1);
    expect(claims.isClaimed("b1")).toBe(true);
    vi.advanceTimersByTime(2);
    expect(claims.isClaimed("b1")).toBe(false);
    expect(streams.size).toBe(0);
    vi.useRealTimers();
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/backup-streams/${opened.streamId}`,
          headers: auth(opened.capability),
        })
      ).statusCode,
    ).toBe(410);
  });

  it("uses rotated host keys on the next open and refuses a cleared file without a restart", async () => {
    vi.stubEnv("BACKUP_RECIPIENTS", R1);
    const initial = await open();
    expect(initial.recipients).toEqual([R1]);
    await app.inject({
      method: "GET",
      url: "/v1/backup-streams/" + initial.streamId,
      headers: auth(initial.capability),
    });
    const identity = readFileSync(identityFile.replace("identity.txt", "identity-pq.txt"), "utf8");
    const rotated = identity.match(/^# public key: (age1pq1\S+)$/m)?.[1];
    if (!rotated) throw new Error("Missing hybrid fixture key");
    setHostKeys(rotated);
    const opened = await open();
    expect(opened.encrypted).toBe(true);
    expect(opened.recipients).toEqual([rotated]);
    const body = (
      await app.inject({
        method: "GET",
        url: `/v1/backup-streams/${opened.streamId}`,
        headers: auth(opened.capability),
      })
    ).rawPayload;
    expect(coreServices.isAgeEncrypted(body)).toBe(true);
    expect(body.length).toBe(opened.contentLength);
    const extracted = join(rootDir, "decrypted");
    await coreServices.extractPortable(
      await decryptStream(
        new Response(new Uint8Array(body)).body as ReadableStream<Uint8Array>,
        identity,
      ),
      extracted,
    );
    expect(sha256(readFileSync(join(extracted, "manifest.json")))).toBe(opened.manifestSha256);
    expect(readFileSync(join(extracted, DUMP))).toEqual(readFileSync(join(backupDir("b1"), DUMP)));
    setHostKeys("");
    await expect(open()).rejects.toThrow();
    expect(claims.isClaimed("b1")).toBe(false);
    expect(streams.size).toBe(0);
  });

  it.each(["age1" + "q".repeat(70), "invalid", R1 + ","])(
    "refuses unusable host keys (%s) before opening a stream",
    async (keys) => {
      setHostKeys(keys);
      await expect(open()).rejects.toThrow();
      expect(claims.isClaimed("b1")).toBe(false);
      expect(streams.size).toBe(0);
    },
  );

  it("cuts the stream and records a failed integrity check for a corrupt component", async () => {
    corruptComponent("b1", DUMP);
    const opened = await open();
    // The injected transport surfaces the destroyed response as an error; a
    // real reader sees its connection end early (below).
    const response = await app
      .inject({
        method: "GET",
        url: `/v1/backup-streams/${opened.streamId}`,
        headers: auth(opened.capability),
      })
      .catch(() => null);
    if (response) expect(response.rawPayload.length).toBeLessThan(opened.contentLength);
    await vi.waitFor(() =>
      expect(coreServices.readBackupChecks(infra()).backups.b1?.integrity?.ok).toBe(false),
    );
    expect(claims.isClaimed("b1")).toBe(false);
  });

  it("opens an export of a backup whose manifest names an unknown scope", async () => {
    writeBackup("b2", { scope: "future-scope" });
    await expect(open("b2")).resolves.toMatchObject({ manifest: { scope: "future-scope" } });
  });

  it("refuses a backup whose component is missing or changed in size, and claims nothing", async () => {
    writeBackup("b3");
    writeFileSync(join(backupDir("b3"), DUMP), "short");
    await expect(open("b3")).rejects.toThrow(`Backup b3 has a changed ${DUMP}`);
    writeBackup("b4");
    await rm(join(backupDir("b4"), "future__state.bin"));
    await expect(open("b4")).rejects.toThrow("Backup b4 is missing future__state.bin");
    expect(claims.isClaimed("b3")).toBe(false);
    expect(claims.isClaimed("b4")).toBe(false);
  });

  it("starts no read while admissions are closed, and keeps the stream for later", async () => {
    let accepting = false;
    const draining = Fastify({ logger: false });
    registerBackupStreamRoutes(draining, { streams, apiToken, admissionsOpen: () => accepting });
    await draining.ready();
    try {
      const opened = await open();
      const request = () =>
        draining.inject({
          method: "GET",
          url: `/v1/backup-streams/${opened.streamId}`,
          headers: auth(opened.capability),
        });
      expect((await request()).statusCode).toBe(503);
      expect(claims.isClaimed("b1")).toBe(true);
      expect(streams.size).toBe(1);
      accepting = true;
      const read = await request();
      expect(read.statusCode).toBe(200);
      expect(read.rawPayload.length).toBe(opened.contentLength);
    } finally {
      await draining.close();
    }
  });

  describe("an open in progress", () => {
    /** Streams whose encryption waits until the test lets it go on. */
    function heldStreams() {
      let proceed!: () => void;
      const held = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      let entered!: () => void;
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const store = new BackupStreams({
        apiToken,
        claims,
        encrypt: async (plain, recipients) => {
          entered();
          await held;
          return coreServices.encryptStream(plain, recipients);
        },
      });
      const heldRuntime = createUnavailableRuntime();
      const run = vi.fn();
      createAdministrativeRuntime(heldRuntime, {
        rootDir,
        backupClaims: claims,
        backupStreams: store,
        runFixedCli: run,
      });
      return { streams: store, runtime: heldRuntime, run, reached, proceed };
    }

    it("holds its claim from the start, so a delete during it is refused as busy", async () => {
      const held = heldStreams();
      const opening = dispatchOpsOperation(
        held.runtime,
        { kind: "backup.export.open", backupId: "b1" },
        context(),
      );
      await held.reached;
      expect(claims.isClaimed("b1")).toBe(true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const deleted = dispatchOpsOperation(
        held.runtime,
        { kind: "backup.delete", backupId: "b1" },
        {
          ...context(),
          claim: { ...context().claim, operation: { kind: "backup.delete" } as never },
        },
      ).catch((error: unknown) => error);
      held.proceed();
      const opened = await opening;
      await vi.advanceTimersByTimeAsync(BACKUP_DELETE_CLAIM_WAIT_MS + 1);
      const failure = await deleted;
      vi.useRealTimers();
      expect((failure as OpsExecutionFailure).errorClass).toBe("busy");
      expect(held.run).not.toHaveBeenCalled();
      expect(opened.encrypted).toBe(true);
      expect(held.streams.size).toBe(1);
    });

    it("gives up and releases its claim when a prepared update cancels it", async () => {
      const held = heldStreams();
      const opening = dispatchOpsOperation(
        held.runtime,
        { kind: "backup.export.open", backupId: "b1" },
        context(),
      ).catch((error: unknown) => error);
      await held.reached;
      claims.cancel("all", "update");
      held.proceed();
      expect(await opening).toBeInstanceOf(Error);
      expect(claims.isClaimed("b1")).toBe(false);
      expect(held.streams.size).toBe(0);
    });

    it("releases its claim when it fails", async () => {
      await rm(join(infra(), ".env"));
      await expect(open()).rejects.toThrow();
      expect(claims.isClaimed("b1")).toBe(false);
    });
  });

  it("returns a result the contract accepts as sent", async () => {
    const opened = await open();
    expect(parseOpsResult("backup.export.open", opened)).toEqual(opened);
  });

  it("is not wired without the agent's streams", async () => {
    const bare = createUnavailableRuntime();
    createAdministrativeRuntime(bare, { rootDir, runFixedCli: vi.fn() });
    await expect(
      dispatchOpsOperation(bare, { kind: "backup.export.open", backupId: "b1" }, context()),
    ).rejects.toBeInstanceOf(OpsNotWiredError);
  });
});

describe("backup export stream over a real connection", () => {
  let baseUrl: string;

  beforeEach(async () => {
    await app.close();
    app = Fastify({ logger: false });
    registerBackupStreamRoutes(app, { streams, apiToken });
    baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  });

  it("serves the API's reader the exact file", async () => {
    const opened = await open();
    const bytes = await withBackupStream(
      { baseUrl, apiToken, streamId: opened.streamId, capability: opened.capability },
      async (body) => Buffer.from(await new Response(body).arrayBuffer()),
    );
    expect(bytes.length).toBe(opened.contentLength);
    await vi.waitFor(() => expect(claims.isClaimed("b1")).toBe(false));
  });

  it("ends the API's read short for a corrupt component", async () => {
    writeBackup("big", { dumpBytes: Buffer.alloc(4 * 1024 * 1024, 7) });
    corruptComponent("big", DUMP);
    const opened = await open("big");
    const outcome = await withBackupStream(
      { baseUrl, apiToken, streamId: opened.streamId, capability: opened.capability },
      async (body) => Buffer.from(await new Response(body).arrayBuffer()).length,
    ).then(
      (count) => count,
      () => "failed" as const,
    );
    // The connection ends before the announced length: the reader fails.
    expect(outcome).toBe("failed");
    await vi.waitFor(() =>
      expect(coreServices.readBackupChecks(infra()).backups.big?.integrity?.ok).toBe(false),
    );
  });

  it("closes the stream when a deletion cancels its claim", async () => {
    writeBackup("big", { dumpBytes: Buffer.alloc(8 * 1024 * 1024, 7) });
    const opened = await open("big");
    const read = withBackupStream(
      { baseUrl, apiToken, streamId: opened.streamId, capability: opened.capability },
      async (body) => {
        const reader = body.getReader();
        let count = (await reader.read()).value?.length ?? 0;
        claims.cancel(["big"], "deletion");
        for (;;) {
          const next = await reader.read();
          if (next.done) return count;
          count += next.value.length;
        }
      },
    );
    const outcome = await read.then(
      (count) => count,
      () => "failed" as const,
    );
    // The connection ends before the announced length: the reader fails.
    expect(outcome).toBe("failed");
    expect(claims.isClaimed("big")).toBe(false);
    expect(streams.size).toBe(0);
  });
});
