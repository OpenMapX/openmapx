import {
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegrationStore } from "../src/lib/integration-store";
import {
  artifact,
  type Fixture,
  fixture,
  loads,
  manifest,
  record,
  roots,
  sha256,
} from "./fixtures/integration-store";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync), rmSync: vi.fn(actual.rmSync) };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterEach(() => {
  vi.mocked(fsyncSync).mockImplementation(realFs.fsyncSync);
  vi.mocked(rmSync).mockImplementation(realFs.rmSync);
});

const signal = new AbortController().signal;
interface RawEntry {
  name: string;
  data?: string | Buffer;
  type?: "0" | "1" | "2" | "5" | "x" | "L" | "K";
  link?: string;
  /** Written into the checksum field instead of the correct sum. */
  checksum?: number;
}

/** A raw ustar archive, for entries a packager never writes. */
function tarGz(entries: RawEntry[], options: { endBlocks?: boolean } = {}) {
  const blocks = entries.flatMap((entry) => {
    const payload = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data ?? "", "utf8");
    const header = Buffer.alloc(512);
    const octal = (offset: number, length: number, value: number) =>
      header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
    header.write(entry.name, 0, 100, "utf8");
    octal(100, 8, 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, payload.length);
    octal(136, 12, 0);
    header.fill(0x20, 148, 156);
    header.write(entry.type ?? "0", 156, 1, "ascii");
    if (entry.link) header.write(entry.link, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    octal(148, 8, entry.checksum ?? header.reduce((sum, byte) => sum + byte, 0));
    return [header, payload, Buffer.alloc((512 - (payload.length % 512)) % 512)];
  });
  const end = (options.endBlocks ?? true) ? [Buffer.alloc(1024)] : [];
  return gzipSync(Buffer.concat([...blocks, ...end]));
}

/** One PAX extended-header record, its length prefix included. */
function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(`${key}=${value}\n`, "utf8");
  let length = body.length + 2;
  for (;;) {
    const next = Buffer.byteLength(String(length)) + 1 + body.length;
    if (next === length) return Buffer.concat([Buffer.from(`${length} `), body]);
    length = next;
  }
}

/** An artifact pin for a raw archive holding `manifest(id)` and one small file per path. */
function artifactWithPaths(
  f: Fixture,
  id: string,
  paths: string[],
  url = "",
): { kind: "artifact"; url: string; sha256: string } {
  const entries: RawEntry[] = [{ name: "manifest.json", data: JSON.stringify(manifest(id)) }];
  for (const [index, path] of paths.entries()) {
    if (Buffer.byteLength(path) > 100) {
      entries.push({ name: "PaxHeader", type: "x", data: paxRecord("path", path) });
    }
    entries.push({ name: path, data: String(index) });
  }
  const bytes = tarGz(entries);
  const path = join(f.root, "..", `${id}-${Math.random()}.tar.gz`);
  roots.push(path);
  writeFileSync(path, bytes);
  const locator = url || `https://artifacts.example.test/${id}/${sha256(bytes).slice(0, 8)}.tar.gz`;
  f.artifacts.set(locator, path);
  return { kind: "artifact", url: locator, sha256: sha256(bytes) };
}

const installed = (f: Fixture, id: string, path = "manifest.json") =>
  readFileSync(
    join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations", id, path),
    "utf8",
  );

describe("integration store", () => {
  it("installs an artifact, records every file and loads it by those digests", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar", { strings: { en: '{"title":"Radar"}' } });
    const published = await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        integrationId: "weather-radar",
        source: { kind: "artifact", url: source.url, sha256: source.sha256 },
        extensionId: "radar-bundle",
      },
      signal,
    );
    expect(published.integrationId).toBe("weather-radar");
    expect(JSON.parse(installed(f, "weather-radar")).id).toBe("weather-radar");
    const recorded = record(f, "weather-radar");
    expect(recorded?.status).toBe("ok");
    expect(recorded?.extensionId).toBe("radar-bundle");
    expect(recorded?.files.map((file) => file.path)).toEqual([
      "manifest.json",
      "openmapx-artifact.json",
      "strings/en.json",
    ]);
    expect(recorded?.pending?.phase).toBe("published");
    expect(loads(f)).toEqual(["weather-radar"]);

    await f.store.settle({
      kind: "catalogIntegration.settle",
      integrationId: "weather-radar",
      transactionId: published.transactionId,
      outcome: "commit",
    });
    expect(record(f, "weather-radar")?.pending).toBeNull();
    const listed = await f.store.list();
    expect(listed.integrations).toMatchObject([
      { integrationId: "weather-radar", status: "ok", pending: null },
    ]);
    expect(listed.unrecorded).toEqual([]);
  });

  it.each([
    "https://sentinel-user:sentinel-password@example.test/integration.tgz",
    "https://example.test/integration.tgz?token=sentinel-query",
    "https://example.test/integration.tgz#sentinel-fragment",
  ])("refuses an unsafe artifact locator before download or durable work: %s", async (url) => {
    const f = fixture();
    await expect(
      f.store.publish(
        {
          kind: "catalogIntegration.publish",
          integrationId: "weather-radar",
          source: { kind: "artifact", url, sha256: "a".repeat(64) },
        },
        signal,
      ),
    ).rejects.toThrow();
    expect(f.downloads).toEqual([]);
    expect(record(f, "weather-radar")).toBeUndefined();
  });

  it("canonicalizes a safe artifact locator before download and persistence", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    const noncanonical = source.url.replace(
      "https://artifacts.example.test/",
      "https://ARTIFACTS.example.test:443/",
    );

    await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        integrationId: "weather-radar",
        source: { kind: "artifact", url: noncanonical, sha256: source.sha256 },
      },
      signal,
    );

    expect(f.downloads).toEqual([source.url]);
    expect(record(f, "weather-radar")?.source).toEqual({
      kind: "artifact",
      url: source.url,
      sha256: source.sha256,
    });
  });

  it("checks a pinned archive outside the installed stores for a host preview", async () => {
    const f = fixture();
    const scratch = join(f.root, "scratch");
    mkdirSync(scratch, { mode: 0o700 });
    const source = await artifact(f, "intg-demo");
    const result = await f.store.inspect(
      { kind: "catalogIntegration.inspect", source },
      signal,
      scratch,
    );
    expect(result).toMatchObject({ valid: true, integrationId: "intg-demo" });
    expect(readdirSync(scratch)).toEqual([]);
    expect(readdirSync(join(f.root, "infra", "docker", "state", "ops-agent"))).toEqual([]);
  });

  it("does not expose provider redirect locators in inspection problems", async () => {
    const secretRedirect = "https://redirect.example.test/archive.tgz?token=sentinel-secret";
    const f = fixture({
      downloadError: new Error(`Too many redirects while fetching ${secretRedirect}`),
    });

    const result = await f.store.inspect(
      {
        kind: "catalogIntegration.inspect",
        source: {
          kind: "artifact",
          url: "https://artifacts.example.test/archive.tgz",
          sha256: "a".repeat(64),
        },
      },
      signal,
    );

    expect(result).toMatchObject({
      valid: false,
      problems: ["The archive could not be downloaded"],
    });
    expect(JSON.stringify(result)).not.toContain("sentinel-secret");
  });

  it("keeps the previous copy until settled and restores it on rollback", async () => {
    const f = fixture();
    const first = await artifact(f, "weather-radar", { region: "eu" });
    const second = await artifact(f, "weather-radar", { region: "us" });
    const publish = (source: typeof first) =>
      f.store.publish(
        {
          kind: "catalogIntegration.publish",
          integrationId: "weather-radar",
          source: { kind: "artifact", url: source.url, sha256: source.sha256 },
          extensionId: "radar-bundle",
        },
        signal,
      );
    const installedFirst = await publish(first);
    await f.store.settle({
      kind: "catalogIntegration.settle",
      integrationId: "weather-radar",
      transactionId: installedFirst.transactionId,
      outcome: "commit",
    });
    const update = await publish(second);
    expect(JSON.parse(installed(f, "weather-radar")).configSchema.properties.region.enum).toEqual([
      "us",
    ]);
    // A change pending settlement refuses another one.
    await expect(publish(first)).rejects.toThrow();

    await f.store.settle({
      kind: "catalogIntegration.settle",
      integrationId: "weather-radar",
      transactionId: update.transactionId,
      outcome: "rollback",
    });
    expect(JSON.parse(installed(f, "weather-radar")).configSchema.properties.region.enum).toEqual([
      "eu",
    ]);
    expect(record(f, "weather-radar")).toMatchObject({
      status: "ok",
      pending: null,
      source: { url: first.url },
    });
    expect(loads(f)).toEqual(["weather-radar"]);
    expect(
      readdirSync(join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations")),
    ).toEqual(["weather-radar"]);
  });

  it("keeps a committed host update successful if cleanup has to wait for recovery", async () => {
    const f = fixture();
    const publish = async (region: string) =>
      f.store.publish(
        {
          kind: "catalogIntegration.publish",
          integrationId: "weather-radar",
          source: await artifact(f, "weather-radar", { region }),
        },
        signal,
      );
    await publish("eu");
    let deferred = "";
    vi.mocked(rmSync).mockImplementation((path, options) => {
      if (String(path).includes("/.agent-backup-")) {
        deferred = String(path);
        throw new Error("storage busy");
      }
      realFs.rmSync(path, options);
    });
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      await expect(publish("us")).resolves.toMatchObject({ integrationId: "weather-radar" });
      expect(warning).toHaveBeenCalledWith(expect.stringMatching(/cleanup/i));
      expect(deferred).toBeTruthy();
      expect(existsSync(deferred)).toBe(true);
      expect(record(f, "weather-radar")?.pending).toBeNull();
      expect(loads(f)).toEqual(["weather-radar"]);
    } finally {
      warning.mockRestore();
      vi.mocked(rmSync).mockImplementation(realFs.rmSync);
    }
    await f.store.recover();
    expect(existsSync(deferred)).toBe(false);
    expect(loads(f)).toEqual(["weather-radar"]);
  });

  it("finishes an operator install without a second command, even when the reply is lost", async () => {
    const f = fixture();
    const first = await artifact(f, "weather-radar", { region: "eu" });
    const second = await artifact(f, "weather-radar", { region: "us" });
    for (const source of [first, second]) {
      // The launcher receives neither reply and never sends a settlement.
      await f.store.publish(
        { kind: "catalogIntegration.publish", integrationId: "weather-radar", source },
        signal,
      );
      expect(record(f, "weather-radar")).toMatchObject({
        extensionId: null,
        pending: null,
        source,
      });
      await f.store.recover();
      expect(record(f, "weather-radar")).toMatchObject({ pending: null, source });
      expect(loads(f)).toEqual(["weather-radar"]);
      expect(
        readdirSync(join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations")),
      ).toEqual(["weather-radar"]);
    }
    await expect(
      f.store.remove({ kind: "catalogIntegration.remove", integrationId: "weather-radar" }),
    ).resolves.toMatchObject({ removed: true });
  });

  it("removes a fresh install on rollback, leaving no record", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    const published = await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        extensionId: "radar-bundle",
        integrationId: "weather-radar",
        source,
      },
      signal,
    );
    await f.store.settle({
      kind: "catalogIntegration.settle",
      integrationId: "weather-radar",
      transactionId: published.transactionId,
      outcome: "rollback",
    });
    expect(
      existsSync(
        join(
          f.root,
          "infra",
          "docker",
          "state",
          "ops-agent",
          "custom-integrations",
          "weather-radar",
        ),
      ),
    ).toBe(false);
    expect(record(f, "weather-radar")).toBeUndefined();
  });

  it("refuses archives that do not match their pin, their id or the declarative rules", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    const publish = (overrides: Record<string, unknown>) =>
      f.store.publish(
        {
          kind: "catalogIntegration.publish",
          integrationId: "weather-radar",
          source: { kind: "artifact", url: source.url, sha256: source.sha256 },
          ...overrides,
        } as Parameters<IntegrationStore["publish"]>[0],
        signal,
      );
    await expect(
      publish({ source: { kind: "artifact", url: source.url, sha256: "0".repeat(64) } }),
    ).rejects.toThrow("expected SHA-256");
    await expect(publish({ integrationId: "other-id" })).rejects.toThrow(
      'installs integration "weather-radar", not "other-id"',
    );
    const linked = join(f.root, "..", `linked-${Math.random()}.tar.gz`);
    roots.push(linked);
    writeFileSync(
      linked,
      tarGz([
        { name: "real.json", data: JSON.stringify(manifest("weather-radar")) },
        { name: "manifest.json", type: "2", link: "real.json" },
      ]),
    );
    f.artifacts.set("https://artifacts.example.test/linked.tar.gz", linked);
    await expect(
      publish({
        source: {
          kind: "artifact",
          url: "https://artifacts.example.test/linked.tar.gz",
          sha256: sha256(readFileSync(linked)),
        },
      }),
    ).rejects.toThrow("Unsupported artifact entry type '2'");
    const builtIn = await artifact(f, "example-routing");
    await expect(
      publish({
        integrationId: "example-routing",
        source: { kind: "artifact", url: builtIn.url, sha256: builtIn.sha256 },
      }),
    ).rejects.toThrow('Built-in integration id "example-routing" is reserved');
    expect(
      readdirSync(join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations")),
    ).toEqual([]);
  });

  const manifestEntry = { name: "manifest.json", data: JSON.stringify(manifest("weather-radar")) };
  /** Publishes `bytes` as an artifact and expects the store to refuse it and keep nothing. */
  async function expectRefusedArchive(bytes: Buffer, message: string) {
    const f = fixture();
    const path = join(f.root, "..", `hostile-${Math.random()}.tar.gz`);
    roots.push(path);
    writeFileSync(path, bytes);
    const url = "https://artifacts.example.test/hostile.tar.gz";
    f.artifacts.set(url, path);
    await expect(
      f.store.publish(
        {
          kind: "catalogIntegration.publish",
          integrationId: "weather-radar",
          source: { kind: "artifact", url, sha256: sha256(bytes) },
        } as Parameters<IntegrationStore["publish"]>[0],
        signal,
      ),
    ).rejects.toThrow(message);
    const custom = join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations");
    expect(readdirSync(custom)).toEqual([]);
  }
  it.each([
    {
      label: "a hard link",
      entries: [manifestEntry, { name: "copy.json", type: "1" as const, link: "manifest.json" }],
      message: "Unsupported artifact entry type '1'",
    },
    {
      label: "a parent-directory path",
      entries: [manifestEntry, { name: "../escape.json", data: "{}" }],
      message: "Unsafe artifact path",
    },
    {
      label: "an absolute path",
      entries: [manifestEntry, { name: "/tmp/escape.json", data: "{}" }],
      message: "Unsafe artifact path",
    },
    {
      label: "a PAX path override that escapes",
      entries: [
        manifestEntry,
        { name: "PaxHeader", type: "x" as const, data: paxRecord("path", "a/../../escape.json") },
        { name: "harmless.json", data: "{}" },
      ],
      message: "Unsafe artifact path",
    },
    {
      label: "a path deeper than 32 components",
      entries: [manifestEntry, { name: Array.from({ length: 33 }, () => "d").join("/"), data: "" }],
      message: "32 components",
    },
    {
      label: "the same entry twice",
      entries: [manifestEntry, manifestEntry],
      message: "Duplicate normalized artifact entry",
    },
    {
      label: "a directory with a payload",
      entries: [manifestEntry, { name: "strings/", type: "5" as const, data: "x" }],
      message: "Artifact directory has a payload",
    },
    {
      label: "a header with a wrong checksum",
      entries: [{ ...manifestEntry, checksum: 1 }],
      message: "Invalid artifact tar header checksum",
    },
    {
      label: "more than 4,096 headers",
      entries: [
        ...Array.from({ length: 4096 }, () => ({ name: "GlobalHead", type: "x" as const })),
        manifestEntry,
      ],
      message: "tar header limit exceeded",
    },
    {
      label: "a GNU long name payload over 1,025 bytes",
      entries: [
        { name: "././@LongLink", type: "L" as const, data: Buffer.alloc(1026, 0).fill("a", 0, 6) },
        manifestEntry,
      ],
      message: "Artifact path exceeds 1,024 UTF-8 bytes",
    },
    {
      label: "a GNU long link payload over 1,025 bytes",
      entries: [
        { name: "././@LongLink", type: "K" as const, data: Buffer.alloc(1026, 0).fill("a", 0, 6) },
        manifestEntry,
      ],
      message: "Artifact link target exceeds 1,024 UTF-8 bytes",
    },
    {
      label: "a whitespace-only name",
      entries: [manifestEntry, { name: "   ", data: "{}" }],
      message: "Unsafe artifact path",
    },
    {
      label: "a whitespace-only PAX path",
      entries: [
        manifestEntry,
        { name: "PaxHeader", type: "x" as const, data: paxRecord("path", " ") },
        { name: "harmless.json", data: "{}" },
      ],
      message: "Unsafe artifact path",
    },
    {
      label: "an entry named exactly '.'",
      entries: [{ name: ".", type: "5" as const }, manifestEntry],
      message: "Unsafe artifact path",
    },
    {
      label: "an entry named './.'",
      entries: [{ name: "./.", type: "5" as const }, manifestEntry],
      message: "Unsafe artifact path",
    },
    {
      label: "an entry with an empty name",
      entries: [{ name: "", type: "5" as const }, manifestEntry],
      message: "Unsafe artifact path",
    },
  ])("refuses an archive with $label and keeps nothing", async ({ entries, message }) => {
    await expectRefusedArchive(tarGz(entries), message);
  });

  it("accepts an archive that lists its root directory as './'", async () => {
    const f = fixture();
    const path = join(f.root, "..", `dot-root-${Math.random()}.tar.gz`);
    roots.push(path);
    const bytes = tarGz([
      { name: "./", type: "5" },
      { ...manifestEntry, name: "./manifest.json" },
    ]);
    writeFileSync(path, bytes);
    const url = "https://artifacts.example.test/dot-root.tar.gz";
    f.artifacts.set(url, path);
    const published = await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        integrationId: "weather-radar",
        source: { kind: "artifact", url, sha256: sha256(bytes) },
      },
      signal,
    );
    expect(published.integrationId).toBe("weather-radar");
  });

  it("refuses an uncompressed tar and keeps nothing", async () => {
    await expectRefusedArchive(
      gunzipSync(tarGz([manifestEntry])),
      "Artifact is not gzip-compressed",
    );
  });

  it("refuses an archive that ends inside a payload", async () => {
    const tar = gunzipSync(tarGz([manifestEntry], { endBlocks: false }));
    await expectRefusedArchive(gzipSync(tar.subarray(0, 512 + 10)), "tar payload is truncated");
  });

  it("lets only an integration's owner change it, and never hands an unrecorded copy to an extension", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    const publish = (extensionId?: string) =>
      f.store.publish(
        {
          kind: "catalogIntegration.publish",
          integrationId: "weather-radar",
          source,
          ...(extensionId ? { extensionId } : {}),
        } as Parameters<IntegrationStore["publish"]>[0],
        signal,
      );
    const settle = (transactionId: string) =>
      f.store.settle({
        kind: "catalogIntegration.settle",
        integrationId: "weather-radar",
        transactionId,
        outcome: "commit",
      });
    await settle((await publish("radar-bundle")).transactionId);
    await expect(publish("another-bundle")).rejects.toThrow("another owner");
    await expect(publish()).rejects.toThrow("another owner");
    await expect(
      f.store.remove({
        kind: "catalogIntegration.remove",
        integrationId: "weather-radar",
        extensionId: "another-bundle",
      }),
    ).rejects.toThrow("another owner");
    await f.store.remove({
      kind: "catalogIntegration.remove",
      integrationId: "weather-radar",
      extensionId: "radar-bundle",
    });
    expect(
      existsSync(
        join(
          f.root,
          "infra",
          "docker",
          "state",
          "ops-agent",
          "custom-integrations",
          "weather-radar",
        ),
      ),
    ).toBe(false);

    // A copy placed by hand: an extension may not take it over; the operator may replace it.
    mkdirSync(
      join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations", "weather-radar"),
    );
    writeFileSync(
      join(
        f.root,
        "infra",
        "docker",
        "state",
        "ops-agent",
        "custom-integrations",
        "weather-radar",
        "manifest.json",
      ),
      JSON.stringify(manifest("weather-radar")),
    );
    await expect(publish("radar-bundle")).rejects.toThrow("another owner");
    await publish();
    expect(record(f, "weather-radar")?.extensionId).toBeNull();
    expect(loads(f)).toEqual(["weather-radar"]);
  });

  it("installs an archive the operator uploaded to the agent's state directory", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    const uploads = services.integrationUploadsDirectory(join(f.root, "infra", "docker"));
    mkdirSync(uploads, { recursive: true, mode: 0o700 });
    copyFileSync(source.path, join(uploads, `${source.sha256}.tar.gz`));
    await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        integrationId: "weather-radar",
        source: { kind: "upload", sha256: source.sha256 },
      },
      signal,
    );
    expect(f.downloads).toEqual([]);
    expect(record(f, "weather-radar")?.source).toEqual({ kind: "upload", sha256: source.sha256 });
    await expect(
      f.store.inspect(
        { kind: "catalogIntegration.inspect", source: { kind: "upload", sha256: "f".repeat(64) } },
        signal,
      ),
    ).resolves.toMatchObject({ valid: false, problems: [expect.stringContaining("No uploaded")] });
  });

  it("refuses a redirected directory and oversized manifest even with a matching digest", async () => {
    const f = fixture();
    const id = "weather-radar";
    const source = await artifact(f, id);
    await f.store.publish(
      { kind: "catalogIntegration.publish", integrationId: id, source },
      signal,
    );
    const infraDir = join(f.root, "infra", "docker");
    const custom = services.agentStatePaths(infraDir).customIntegrations;
    const directory = join(custom, id);
    const moved = join(f.root, "moved");
    renameSync(directory, moved);
    symlinkSync(moved, directory);
    expect((await f.store.list()).integrations[0]?.status).toBe("needs_reinstall");
    rmSync(directory);
    renameSync(moved, directory);
    const oversized = Buffer.alloc(services.MAX_INTEGRATION_MANIFEST_BYTES + 1, 32);
    writeFileSync(join(directory, "manifest.json"), oversized);
    const reading = services.readIntegrationRecords(infraDir);
    const file = reading.records.get(id)?.files.find((entry) => entry.path === "manifest.json");
    if (!file) throw new Error("Missing test record");
    file.sha256 = sha256(oversized);
    expect(services.installedIntegrationInventory(reading, custom).integrations[0]?.status).toBe(
      "needs_reinstall",
    );
  });

  it("reports a changed manifest and unrecorded directories", async () => {
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    await f.store.publish(
      { kind: "catalogIntegration.publish", integrationId: "weather-radar", source },
      signal,
    );
    writeFileSync(
      join(
        f.root,
        "infra",
        "docker",
        "state",
        "ops-agent",
        "custom-integrations",
        "weather-radar",
        "manifest.json",
      ),
      JSON.stringify(manifest("weather-radar", "us")),
    );
    mkdirSync(
      join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations", "hand-placed"),
    );
    const listed = await f.store.list();
    expect(listed.integrations).toMatchObject([
      { integrationId: "weather-radar", status: "needs_reinstall" },
    ]);
    expect(listed.unrecorded).toEqual(["hand-placed"]);
    expect(loads(f)).toEqual([]);
  });

  it("undoes a transaction interrupted before its files were in place", async () => {
    const f = fixture();
    const first = await artifact(f, "weather-radar", { region: "eu" });
    const second = await artifact(f, "weather-radar", { region: "us" });
    const published = await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        extensionId: "radar-bundle",
        integrationId: "weather-radar",
        source: first,
      },
      signal,
    );
    await f.store.settle({
      kind: "catalogIntegration.settle",
      integrationId: "weather-radar",
      transactionId: published.transactionId,
      outcome: "commit",
    });
    // Interrupted after the new copy was moved in, before the record said so.
    const update = await f.store.publish(
      {
        kind: "catalogIntegration.publish",
        extensionId: "radar-bundle",
        integrationId: "weather-radar",
        source: second,
      },
      signal,
    );
    const path = services.integrationRecordPath(join(f.root, "infra", "docker"), "weather-radar");
    const current = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({
        ...current,
        ...current.pending.previous,
        pending: { ...current.pending, phase: "prepared" },
      }),
      { mode: 0o600 },
    );
    mkdirSync(
      join(
        f.root,
        "infra",
        "docker",
        "state",
        "ops-agent",
        "custom-integrations",
        `.agent-stage-${"a".repeat(24)}`,
      ),
    );
    mkdirSync(
      join(
        f.root,
        "infra",
        "docker",
        "state",
        "ops-agent",
        "custom-integrations",
        `.agent-backup-gone-itx1_${"b".repeat(24)}`,
      ),
    );
    expect(loads(f)).toEqual(["weather-radar"]);

    await f.store.recover();
    expect(JSON.parse(installed(f, "weather-radar")).configSchema.properties.region.enum).toEqual([
      "eu",
    ]);
    expect(record(f, "weather-radar")).toMatchObject({ pending: null, source: { url: first.url } });
    expect(
      readdirSync(join(f.root, "infra", "docker", "state", "ops-agent", "custom-integrations")),
    ).toEqual(["weather-radar"]);
    expect(update.transactionId).toMatch(/^itx1_/);
  });

  const publish = (f: Fixture, id: string, source: ReturnType<typeof artifactWithPaths>) =>
    f.store.publish(
      { kind: "catalogIntegration.publish", integrationId: id, source, extensionId: "bundle" },
      signal,
    );
  // Outside `assets/`, whose own file limit is lower than the store's.
  const files = (count: number) => Array.from({ length: count }, (_, i) => `static/f${i}.bin`);
  /** These tests count files and bytes; flushing each extracted file to disk only slows them. */
  const skipFsync = () => vi.mocked(fsyncSync).mockImplementation(() => undefined);

  it("installs an integration with 1,024 files and refuses 1,025", async () => {
    skipFsync();
    const f = fixture();
    // manifest.json plus 1,023 files, then plus 1,024
    await expect(
      publish(f, "many-files", artifactWithPaths(f, "many-files", files(1_023))),
    ).resolves.toMatchObject({ integrationId: "many-files" });
    await expect(
      publish(f, "too-many", artifactWithPaths(f, "too-many", files(1_024))),
    ).rejects.toThrow("An integration may hold at most 1024 regular files");
  });

  // The file-count test exercises full extraction. Seed an existing inventory
  // here so each byte-budget case only needs to extract the marginal files.
  function nearlyFullInventory() {
    const f = fixture();
    const infra = join(f.root, "infra", "docker");
    const sha256 = "0".repeat(64);
    const files = [
      ...Array.from({ length: 1_023 }, (_, i) => ({
        path: `${"a".repeat(250)}/${"b".repeat(250)}/${String(i).padStart(4, "0")}${"x".repeat(38)}`,
        sha256,
      })),
      { path: "manifest.json", sha256 },
    ];
    expect(services.recordedInventoryBytes(files)).toBe(
      services.MAX_RECORDED_INVENTORY_BYTES - 531,
    );
    mkdirSync(services.integrationRecordsDirectory(infra), { recursive: true, mode: 0o700 });
    writeFileSync(
      services.integrationRecordPath(infra, "existing"),
      JSON.stringify({
        version: services.INTEGRATION_RECORD_VERSION,
        integrationId: "existing",
        extensionId: null,
        status: "ok",
        reason: null,
        source: { kind: "upload", sha256 },
        files,
        pending: null,
      }),
      { mode: 0o600 },
    );
    expect(record(f, "existing")?.files).toHaveLength(1_024);
    return f;
  }

  it("refuses an install whose paths would overflow one inspection", async () => {
    const f = nearlyFullInventory();
    const paths = [Array.from({ length: 6 }, () => "a".repeat(100)).join("/")];
    await expect(
      publish(f, "long-paths", artifactWithPaths(f, "long-paths", paths)),
    ).rejects.toThrow("Installed integrations would exceed what one inspection can report");
  });

  it("counts a path's JSON escapes against the inspection budget", async () => {
    const f = nearlyFullInventory();
    // The unescaped path fits with the manifest and locator. JSON doubles each quote.
    const paths = [`static/${'"'.repeat(170)}`];
    await expect(
      publish(f, "quoted-paths", artifactWithPaths(f, "quoted-paths", paths)),
    ).rejects.toThrow("Installed integrations would exceed what one inspection can report");
  });

  it("counts an artifact's URL against the inspection budget", async () => {
    const f = nearlyFullInventory();
    const longUrl = `https://artifacts.example.test/${"u".repeat(600)}/url-budget.tar.gz`;
    await expect(
      publish(f, "url-budget", artifactWithPaths(f, "url-budget", [], longUrl)),
    ).rejects.toThrow("Installed integrations would exceed what one inspection can report");
    await expect(
      publish(f, "url-budget", artifactWithPaths(f, "url-budget", [])),
    ).resolves.toMatchObject({
      integrationId: "url-budget",
    });
  });

  it("measures an inventory entry as its path as JSON plus 96 bytes", () => {
    const entry = (path: string) => [{ path, sha256: "0".repeat(64) }];
    expect(services.recordedInventoryBytes(entry("manifest.json"))).toBe(109);
    expect(services.recordedInventoryBytes(entry('"'.repeat(10)))).toBe(20 + 96);
    expect(
      services.recordedSourceBytes({
        kind: "artifact",
        url: "https://example.test/a.tar.gz",
        sha256: "0".repeat(64),
      }),
    ).toBe(31);
    expect(services.recordedSourceBytes({ kind: "upload", sha256: "0".repeat(64) })).toBe(0);
  });
});
