import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createGunzip, gzipSync } from "node:zlib";
import { extract as extractTar, pack as packTar } from "tar-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentStatePaths } from "../agent-state";
import {
  assertRecordableExtensions,
  checkExtensionStateSources,
  restoreExtensionState,
  writeExtensionState,
} from "../extension-state-archive";
import { integrationRecordsDirectory } from "../integration-records";
import { writeRecordedRepository } from "./__fixtures__/recorded-repository";

// Frozen once released: every later release's `restore-instance` must read
// this archive layout. Never edit the fixture.
const PINNED_FIXTURE_DIGEST = "df5e1828c4d7587b9caff49efe9fdb7f0c6e019aa8828838e777cd06707591ff";

interface FixtureEntry {
  path: string;
  type: "file" | "directory";
  mode: number;
  sha256?: string;
  base64?: string;
}

const rawFixture = () =>
  readFileSync(new URL("./fixtures/extension-state-v1.json", import.meta.url));
const fixture = (): FixtureEntry[] => JSON.parse(rawFixture().toString("utf8"));

interface Member {
  path: string;
  type: string;
  mode: number;
  sha256?: string;
}

let tmp: string;
let out: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-extension-state-"));
  out = join(tmp, `extension-state-${randomUUID()}.tar.gz`);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A fresh `infra/docker` below its own root. */
function emptyInfra(): string {
  const infra = join(mkdtempSync(join(tmp, "root-")), "infra", "docker");
  mkdirSync(infra, { recursive: true });
  return infra;
}

function serviceManifest(id: string) {
  return {
    id,
    name: id,
    version: "1.0.0",
    platform: "1.0",
    quality: "community",
    container: {
      image: `registry.example.test/${id}`,
      tag: "1",
      digest: `sha256:${"a".repeat(64)}`,
      memory: "256m",
    },
  };
}

/** An integration installed and recorded as the operations agent leaves it. */
function writeRecordedIntegration(
  infra: string,
  integrationId: string,
  extensionId: string | null,
  files: Record<string, string>,
) {
  const directory = join(agentStatePaths(infra).customIntegrations, integrationId);
  const recorded = Object.entries(files)
    .map(([path, contents]) => {
      mkdirSync(dirname(join(directory, path)), { recursive: true, mode: 0o755 });
      writeFileSync(join(directory, path), contents, { mode: 0o644 });
      return { path, sha256: sha256(Buffer.from(contents)) };
    })
    .sort((left, right) => (left.path < right.path ? -1 : 1));
  chmodSync(agentStatePaths(infra).customIntegrations, 0o700);
  const records = integrationRecordsDirectory(infra);
  mkdirSync(records, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(records, `${integrationId}.json`),
    JSON.stringify({
      version: 1,
      integrationId,
      extensionId,
      status: "ok",
      reason: null,
      source: { kind: "upload", sha256: "b".repeat(64) },
      files: recorded,
      pending: null,
    }),
    { mode: 0o600 },
  );
}

/** Agent state no extension-state archive may carry. */
function writeOtherAgentState(infra: string) {
  const paths = agentStatePaths(infra);
  mkdirSync(paths.extensionDatabase, { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.extensionDatabase, "ext_demo_ext"), "role-password", { mode: 0o600 });
  writeFileSync(paths.journal, "{}\n", { mode: 0o600 });
  mkdirSync(paths.configurationCandidates, { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.configurationCandidates, "candidate.json"), "{}", { mode: 0o600 });
  mkdirSync(join(paths.directory, "integration-uploads"), { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.directory, "integration-uploads", "upload.tar.gz"), "x");
}

/** A community repository of `extensionId` and its integration `demo`. */
function infraWithExtension(extensionId: string, options: { rolePassword?: boolean } = {}) {
  const infra = emptyInfra();
  writeRecordedRepository(dirname(dirname(infra)), {
    extensionId,
    services: [{ id: "demo-svc", manifest: serviceManifest("demo-svc") }],
  });
  chmodSync(agentStatePaths(infra).community, 0o700);
  writeRecordedIntegration(infra, "demo", extensionId, {
    "manifest.json": '{"id":"demo"}\n',
    "dist/backend/index.mjs": "export default {};\n",
  });
  if (options.rolePassword) writeOtherAgentState(infra);
  return infra;
}

function infraWithIntegrationOnly(extensionId: string) {
  const infra = emptyInfra();
  writeRecordedIntegration(infra, "overlay", extensionId, {
    "manifest.json": '{"id":"overlay"}\n',
    "dist/index.mjs": "export default {};\n",
  });
  return infra;
}

const demo = [{ id: "demo-ext", version: "1.2.0" }];
const deps = { readInstalledExtensions: async () => demo };

/** Every member of a gzip-compressed tar, in order, with its contents' digest. */
async function members(file: string): Promise<Member[]> {
  const tar = extractTar();
  createReadStream(file).pipe(createGunzip()).pipe(tar);
  const list: Member[] = [];
  for await (const entry of tar) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry) chunks.push(chunk as Buffer);
    const { name, type, mode } = entry.header;
    list.push({
      path: name,
      type: type ?? "file",
      mode: (mode ?? 0) & 0o7777,
      ...(type === "file" ? { sha256: sha256(Buffer.concat(chunks)) } : {}),
    });
  }
  return list;
}

interface BuildEntry {
  name: string;
  type?: "file" | "directory" | "symlink" | "link";
  mode?: number;
  contents?: Buffer | string;
  linkname?: string;
}

/** Writes a gzip-compressed tar holding exactly `entries`. */
async function buildArchive(entries: BuildEntry[]): Promise<string> {
  const tar = packTar();
  const chunks: Buffer[] = [];
  const collected = (async () => {
    for await (const chunk of tar) chunks.push(chunk as Buffer);
  })();
  for (const entry of entries) {
    const type = entry.type ?? "file";
    const contents = Buffer.from(entry.contents ?? "");
    await new Promise<void>((resolve, reject) => {
      const header = {
        name: entry.name,
        type,
        mode: entry.mode ?? (type === "directory" ? 0o755 : 0o644),
        ...(entry.linkname === undefined ? {} : { linkname: entry.linkname }),
      };
      const done = (error?: Error | null) => (error ? reject(error) : resolve());
      if (type === "file") tar.entry({ ...header, size: contents.length }, contents, done);
      else tar.entry({ ...header, size: 0 }, Buffer.alloc(0), done);
    });
  }
  tar.finalize();
  await collected;
  const file = join(tmp, `built-${randomUUID()}.tar.gz`);
  writeFileSync(file, gzipSync(Buffer.concat(chunks)));
  return file;
}

/** Every member of `file` again, as entries `buildArchive` writes. */
async function entriesOf(file: string): Promise<BuildEntry[]> {
  const tar = extractTar();
  createReadStream(file).pipe(createGunzip()).pipe(tar);
  const list: BuildEntry[] = [];
  for await (const entry of tar) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry) chunks.push(chunk as Buffer);
    list.push({
      name: entry.header.name,
      type: entry.header.type as BuildEntry["type"],
      mode: entry.header.mode ?? 0,
      contents: Buffer.concat(chunks),
    });
  }
  return list;
}

/** A copy of `file` with `path`'s contents replaced. */
async function rewriteMember(file: string, path: string, contents: string): Promise<string> {
  const entries = await entriesOf(file);
  const entry = entries.find((candidate) => candidate.name === path);
  if (!entry) throw new Error(`No member ${path}`);
  entry.contents = contents;
  return buildArchive(entries);
}

/** A copy of `file` with `extra` appended. */
async function withMembers(file: string, extra: BuildEntry[]): Promise<string> {
  return buildArchive([...(await entriesOf(file)), ...extra]);
}

/** The agent's state directory holds nothing but `expected`. */
function expectStateEntries(infra: string, expected: string[]) {
  const directory = agentStatePaths(infra).directory;
  const entries = existsSync(directory) ? readdirSync(directory).sort() : [];
  expect(entries).toEqual([...expected].sort());
}

describe("the extension-state archive", () => {
  it("archives the records and integration files but no role passwords", async () => {
    const infra = infraWithExtension("demo-ext", { rolePassword: true });
    const { extensions } = await writeExtensionState(infra, out, {
      readInstalledExtensions: async () => [{ id: "demo-ext", version: "1.2.0" }],
    });
    expect(extensions).toEqual([{ id: "demo-ext", version: "1.2.0" }]);
    const paths = (await members(out)).map((member) => member.path);
    expect(paths.some((path) => path.startsWith("extension-database/"))).toBe(false);
    expect(paths.some((path) => path.startsWith("community/"))).toBe(true);
    expect(paths).toContain("custom-integrations/demo/dist/backend/index.mjs");
    expect(paths).toContain("integrations/demo.json");
    expect(
      paths.every(
        (path) =>
          path === "extensions.json" ||
          ["community/", "custom-integrations/", "integrations/"].some((top) =>
            path.startsWith(top),
          ),
      ),
    ).toBe(true);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it("lists an integration-only extension with its version", async () => {
    const infra = infraWithIntegrationOnly("overlay-ext");
    const { extensions } = await writeExtensionState(infra, out, {
      readInstalledExtensions: async () => [{ id: "overlay-ext", version: "0.3.0" }],
    });
    expect(extensions).toEqual([{ id: "overlay-ext", version: "0.3.0" }]);
    const paths = (await members(out)).map((member) => member.path);
    expect(paths.some((path) => path.startsWith("custom-integrations/"))).toBe(true);
    expect(paths).toContain("community/");
  });

  it("writes the three directories even when the agent has none of them", async () => {
    const infra = emptyInfra();
    await expect(
      writeExtensionState(infra, out, { readInstalledExtensions: async () => [] }),
    ).resolves.toEqual({ extensions: [] });
    expect((await members(out)).map((member) => [member.path, member.mode])).toEqual([
      ["extensions.json", 0o600],
      ["community/", 0o700],
      ["custom-integrations/", 0o700],
      ["integrations/", 0o700],
    ]);
  });

  it("leaves out the agent's staging directories and temporary records", async () => {
    const infra = infraWithExtension("demo-ext");
    const paths = agentStatePaths(infra);
    mkdirSync(join(paths.community, `.stage-${"c".repeat(24)}`));
    writeFileSync(join(paths.community, `.stage-${"c".repeat(24)}`, "partial"), "x");
    mkdirSync(join(paths.customIntegrations, `.agent-stage-${"d".repeat(24)}`));
    writeFileSync(join(integrationRecordsDirectory(infra), ".demo.json.0123456789abcdef.tmp"), "x");
    await writeExtensionState(infra, out, deps);
    const listed = (await members(out)).map((member) => member.path);
    expect(listed.some((path) => path.includes("stage-"))).toBe(false);
    expect(listed.some((path) => path.endsWith(".tmp"))).toBe(false);
  });

  it("retries when an install changes the store during capture and fails after three", async () => {
    const infra = infraWithExtension("demo-ext");
    const file = join(agentStatePaths(infra).customIntegrations, "demo", "manifest.json");
    let changes = 0;
    const storeChangesDuringCapture = (times: number) => () => {
      if (changes >= times) return;
      changes += 1;
      writeFileSync(file, `{"id":"demo","change":${changes}}\n`);
    };
    await expect(
      writeExtensionState(infra, out, { ...deps, afterCopy: storeChangesDuringCapture(3) }),
    ).rejects.toThrow("Extensions changed while the backup was written; try again");
    expect(existsSync(out)).toBe(false);

    changes = 0;
    await expect(
      writeExtensionState(infra, out, { ...deps, afterCopy: storeChangesDuringCapture(2) }),
    ).resolves.toEqual({ extensions: demo });
    expect(changes).toBe(2);
  });

  it("detects a record rewritten with the same size and modification time", async () => {
    const infra = infraWithIntegrationOnly("overlay-ext");
    const record = join(integrationRecordsDirectory(infra), "overlay.json");
    const original = readFileSync(record, "utf8");
    const { atime, mtime } = statSync(record);
    let changed = false;
    await expect(
      writeExtensionState(infra, out, {
        readInstalledExtensions: async () => [],
        readAttempts: 1,
        afterCopy: async () => {
          if (changed) return;
          changed = true;
          writeFileSync(record, original.replace("overlay-ext", "overlay-xxx"));
          const { utimesSync } = await import("node:fs");
          utimesSync(record, atime, mtime);
        },
      }),
    ).rejects.toThrow("Extensions changed while the backup was written; try again");
  });

  it("never replaces a file already at the output path", async () => {
    const infra = infraWithExtension("demo-ext");
    writeFileSync(out, "someone else's");
    await expect(writeExtensionState(infra, out, deps)).rejects.toThrow("EEXIST");
    expect(readFileSync(out, "utf8")).toBe("someone else's");
  });

  it("refuses a link in the agent's extension state before writing", async () => {
    const infra = infraWithExtension("demo-ext");
    symlinkSync("/etc/passwd", join(agentStatePaths(infra).customIntegrations, "demo", "link"));
    expect(() => checkExtensionStateSources(infra, demo)).toThrow(
      "The extension state holds custom-integrations/demo/link, which is not a regular file or directory",
    );
    await expect(writeExtensionState(infra, out, deps)).rejects.toThrow(
      "which is not a regular file or directory",
    );
    expect(existsSync(out)).toBe(false);
  });

  it.each([
    ["an empty version", ""],
    ["a version longer than 256 characters", "1".repeat(257)],
    ["a version with a newline", "1.0\n"],
    ["a version beyond ASCII", "1.0.0-ä"],
  ])("refuses %s before writing anything", async (_label, version) => {
    const infra = infraWithExtension("demo-ext");
    const installed = [{ id: "demo-ext", version }];
    expect(() => assertRecordableExtensions(installed)).toThrow(
      "Extension demo-ext has a version this backup format cannot record",
    );
    expect(() => checkExtensionStateSources(infra, installed)).toThrow(
      "Extension demo-ext has a version this backup format cannot record",
    );
    await expect(
      writeExtensionState(infra, out, { readInstalledExtensions: async () => installed }),
    ).rejects.toThrow("Extension demo-ext has a version this backup format cannot record");
    expect(existsSync(out)).toBe(false);
  });

  it("accepts a version of exactly 256 printable characters", () => {
    expect(() =>
      assertRecordableExtensions([{ id: "demo-ext", version: `${"~".repeat(255)} ` }]),
    ).not.toThrow();
  });

  it("refuses an id or a count the manifest cannot record", () => {
    expect(() => assertRecordableExtensions([{ id: "Demo Ext", version: "1.0.0" }])).toThrow(
      'Extension "Demo Ext" has an id this backup format cannot record',
    );
    expect(() =>
      assertRecordableExtensions(
        Array.from({ length: 513 }, (_, index) => ({ id: `ext-${index}`, version: "1.0.0" })),
      ),
    ).toThrow("More than 512 extensions are installed; this backup format records at most 512");
  });

  it("refuses an extension installed twice", () => {
    expect(() =>
      assertRecordableExtensions([
        { id: "demo-ext", version: "1" },
        { id: "demo-ext", version: "2" },
      ]),
    ).toThrow("Extension demo-ext is installed twice");
  });

  it("restores onto an empty host and verifies every file", async () => {
    const infra = infraWithExtension("demo-ext", { rolePassword: true });
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, out)).resolves.toEqual({
      extensions: [{ id: "demo-ext", version: "1.2.0" }],
    });
    const restored = agentStatePaths(fresh);
    expect(
      readFileSync(
        join(restored.customIntegrations, "demo", "dist", "backend", "index.mjs"),
        "utf8",
      ),
    ).toBe("export default {};\n");
    expect(statSync(restored.customIntegrations).mode & 0o777).toBe(0o700);
    expect(statSync(join(restored.customIntegrations, "demo", "manifest.json")).mode & 0o777).toBe(
      0o644,
    );
    expect(statSync(join(integrationRecordsDirectory(fresh), "demo.json")).mode & 0o777).toBe(
      0o600,
    );
    expectStateEntries(fresh, ["community", "custom-integrations", "integrations"]);
  });

  it("refuses a tampered integration file and leaves nothing", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const tampered = await rewriteMember(
      out,
      "custom-integrations/demo/dist/backend/index.mjs",
      "x",
    );
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, tampered)).rejects.toThrow(
      "Extension demo-ext does not verify: the files of integration demo do not match its record",
    );
    expect(readdirSync(agentStatePaths(fresh).directory)).not.toContain("custom-integrations");
    expectStateEntries(fresh, []);
  });

  it("refuses an integration file its record does not list", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const extended = await withMembers(out, [
      { name: "custom-integrations/demo/extra.mjs", contents: "x" },
    ]);
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, extended)).rejects.toThrow(/does not verify/);
    expectStateEntries(fresh, []);
  });

  it("refuses a tampered community manifest and leaves nothing", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const member = (await members(out)).find((entry) => entry.path.endsWith("service.json"));
    if (!member) throw new Error("No service manifest archived");
    const tampered = await rewriteMember(out, member.path, '{"id":"other"}');
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, tampered)).rejects.toThrow(
      "Extension demo-ext does not verify: its checkout does not match its record",
    );
    expectStateEntries(fresh, []);
  });

  it("refuses onto a host that already has extension state", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    await expect(restoreExtensionState(infra, out)).rejects.toThrow(
      "Extension state already exists on this host",
    );
  });

  it("restores over empty extension directories", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    mkdirSync(agentStatePaths(fresh).community, { recursive: true });
    mkdirSync(agentStatePaths(fresh).customIntegrations, { recursive: true });
    await expect(restoreExtensionState(fresh, out)).resolves.toEqual({ extensions: demo });
  });

  it("accepts identical existing state when asked to verify, and refuses different state", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await restoreExtensionState(fresh, out);
    await expect(restoreExtensionState(fresh, out, { allowExisting: "verify" })).resolves.toEqual({
      extensions: [{ id: "demo-ext", version: "1.2.0" }],
    });
    expectStateEntries(fresh, ["community", "custom-integrations", "integrations"]);
    writeFileSync(
      join(agentStatePaths(fresh).customIntegrations, "demo", "dist", "backend", "index.mjs"),
      "changed",
    );
    await expect(restoreExtensionState(fresh, out, { allowExisting: "verify" })).rejects.toThrow(
      "Extension state on this host differs from the backup; reset and start again",
    );
    expectStateEntries(fresh, ["community", "custom-integrations", "integrations"]);
  });

  it("restores when the archive lists the expected extensions", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await expect(
      restoreExtensionState(fresh, out, { expected: [{ id: "demo-ext", version: "1.2.0" }] }),
    ).resolves.toEqual({ extensions: demo });
  });

  it.each([
    [
      "an extension the archive lacks",
      [
        { id: "demo-ext", version: "1.2.0" },
        { id: "other-ext", version: "2.0.0" },
      ],
      "the manifest lists extension other-ext 2.0.0, which the archive does not",
    ],
    [
      "an extension the manifest lacks",
      [],
      "the archive lists extension demo-ext 1.2.0, which the manifest does not",
    ],
    [
      "another version",
      [{ id: "demo-ext", version: "1.3.0" }],
      "extension demo-ext is version 1.2.0 in the archive and 1.3.0 in the manifest",
    ],
  ])(
    "refuses an archive whose list differs from the expected one: %s, before publishing",
    async (_case, expected, difference) => {
      const infra = infraWithExtension("demo-ext");
      await writeExtensionState(infra, out, deps);
      const fresh = emptyInfra();
      await expect(restoreExtensionState(fresh, out, { expected })).rejects.toThrow(
        `The extension state archive does not match the backup's manifest: ${difference}`,
      );
      expectStateEntries(fresh, []);
    },
  );

  it("refuses existing state with a different mode when asked to verify", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await restoreExtensionState(fresh, out);
    chmodSync(join(agentStatePaths(fresh).customIntegrations, "demo", "manifest.json"), 0o600);
    await expect(restoreExtensionState(fresh, out, { allowExisting: "verify" })).rejects.toThrow(
      "Extension state on this host differs from the backup",
    );
  });

  it.each([
    ["the first", ["custom-integrations", "integrations"]],
    ["the second", ["integrations"]],
  ] as const)(
    "completes a restore killed after %s rename when asked to verify",
    async (_label, unpublished) => {
      const infra = infraWithExtension("demo-ext");
      await writeExtensionState(infra, out, deps);
      const complete = emptyInfra();
      await restoreExtensionState(complete, out);
      const fresh = emptyInfra();
      await restoreExtensionState(fresh, out);
      const paths = agentStatePaths(fresh);
      const location = {
        "custom-integrations": paths.customIntegrations,
        integrations: integrationRecordsDirectory(fresh),
      };
      for (const name of unpublished) rmSync(location[name], { recursive: true, force: true });
      mkdirSync(join(paths.directory, ".extension-state-Kil1ed"));

      const resumed = restoreExtensionState(fresh, out, { allowExisting: "verify" });
      await expect(resumed).resolves.toEqual({ extensions: demo });
      expectStateEntries(fresh, ["community", "custom-integrations", "integrations"]);
      const comparable = async (infraDir: string, file: string) => {
        await writeExtensionState(infraDir, file, deps);
        return (await members(file)).filter((member) => member.path !== "extensions.json");
      };
      expect(await comparable(fresh, join(tmp, "resumed.tar.gz"))).toEqual(
        await comparable(complete, join(tmp, "complete.tar.gz")),
      );
    },
  );

  it("refuses a resumed restore whose published directory differs from the archive", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await restoreExtensionState(fresh, out);
    rmSync(integrationRecordsDirectory(fresh), { recursive: true, force: true });
    writeFileSync(
      join(agentStatePaths(fresh).customIntegrations, "demo", "dist", "backend", "index.mjs"),
      "changed",
    );
    await expect(restoreExtensionState(fresh, out, { allowExisting: "verify" })).rejects.toThrow(
      "Extension state on this host differs from the backup",
    );
    expectStateEntries(fresh, ["community", "custom-integrations"]);
  });

  it("verifies the archive even when the host already holds the same state", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await restoreExtensionState(fresh, out);
    const tamperedPath = "custom-integrations/demo/dist/backend/index.mjs";
    writeFileSync(
      join(agentStatePaths(fresh).customIntegrations, "demo", "dist", "backend", "index.mjs"),
      "x",
    );
    const tampered = await rewriteMember(out, tamperedPath, "x");
    await expect(
      restoreExtensionState(fresh, tampered, { allowExisting: "verify" }),
    ).rejects.toThrow(
      "Extension demo-ext does not verify: the files of integration demo do not match its record",
    );
  });

  it("verifies a fresh install that is being prepared as its readers would trust it", async () => {
    const infra = infraWithIntegrationOnly("overlay-ext");
    const recordPath = join(integrationRecordsDirectory(infra), "overlay.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    writeFileSync(
      recordPath,
      JSON.stringify({
        ...record,
        status: "needs_reinstall",
        reason: "Installing",
        source: null,
        files: [],
        pending: {
          transactionId: `itx1_${"e".repeat(24)}`,
          phase: "prepared",
          replaced: false,
          previous: null,
          next: {
            extensionId: record.extensionId,
            status: "ok",
            reason: null,
            source: record.source,
            files: record.files,
          },
        },
      }),
      { mode: 0o600 },
    );
    const installed = { readInstalledExtensions: async () => [] };
    await writeExtensionState(infra, out, installed);
    await expect(restoreExtensionState(emptyInfra(), out)).resolves.toEqual({ extensions: [] });

    const tampered = await rewriteMember(out, "custom-integrations/overlay/dist/index.mjs", "x");
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, tampered)).rejects.toThrow(
      "Extension overlay-ext does not verify: the files of integration overlay do not match its record",
    );
    expectStateEntries(fresh, []);

    rmSync(join(agentStatePaths(infra).customIntegrations, "overlay"), {
      recursive: true,
      force: true,
    });
    const unplaced = join(tmp, "unplaced.tar.gz");
    await writeExtensionState(infra, unplaced, installed);
    await expect(restoreExtensionState(emptyInfra(), unplaced)).resolves.toEqual({
      extensions: [],
    });
  });

  it("removes the staging directories a killed restore left behind", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    const directory = agentStatePaths(fresh).directory;
    const leftover = join(directory, ".extension-state-AbC123");
    mkdirSync(join(leftover, "community", "closed"), { recursive: true });
    writeFileSync(join(leftover, "community", "closed", "file"), "x");
    chmodSync(join(leftover, "community", "closed"), 0o500);
    writeFileSync(join(directory, ".extension-state-file00"), "not a directory");
    await expect(restoreExtensionState(fresh, out)).resolves.toEqual({ extensions: demo });
    expectStateEntries(fresh, [
      ".extension-state-file00",
      "community",
      "custom-integrations",
      "integrations",
    ]);
  });

  it("restores normally when asked to verify onto a host without extension state", async () => {
    const infra = infraWithExtension("demo-ext");
    await writeExtensionState(infra, out, deps);
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, out, { allowExisting: "verify" })).resolves.toEqual({
      extensions: demo,
    });
    expectStateEntries(fresh, ["community", "custom-integrations", "integrations"]);
  });

  const extensionsJson = Buffer.from(
    `${JSON.stringify({ version: 1, extensions: [] }, null, 2)}\n`,
  );
  const base: BuildEntry[] = [
    { name: "extensions.json", contents: extensionsJson, mode: 0o600 },
    { name: "community/", type: "directory", mode: 0o700 },
    { name: "custom-integrations/", type: "directory", mode: 0o700 },
    { name: "integrations/", type: "directory", mode: 0o700 },
  ];

  it("restores an archive with empty directories", async () => {
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, await buildArchive(base))).resolves.toEqual({
      extensions: [],
    });
  });

  it.each<[string, BuildEntry[], string]>([
    ["a parent reference", [{ name: "../escaped" }], "unsafe path"],
    ["an absolute path", [{ name: "/tmp/escaped" }], "unsafe path"],
    ["a parent reference inside a directory", [{ name: "community/../../escaped" }], "unsafe path"],
    [
      "a symbolic link",
      [{ name: "community/link", type: "symlink", linkname: "/etc" }],
      "is not a regular file or directory",
    ],
    [
      "a hard link",
      [{ name: "community/hard", type: "link", linkname: "extensions.json" }],
      "is not a regular file or directory",
    ],
    ["a file in a directory it does not list", [{ name: "community/missing/file" }], "outside"],
    ["an unknown top-level path", [{ name: "jobs.json" }], "unknown path"],
    ["a duplicate", [{ name: "community/", type: "directory" }], "twice"],
  ])("refuses a member with %s and leaves nothing", async (_label, extra, message) => {
    const fresh = emptyInfra();
    const archive = await buildArchive([...base, ...extra]);
    await expect(restoreExtensionState(fresh, archive)).rejects.toThrow(message);
    expectStateEntries(fresh, []);
    expect(existsSync(join(dirname(dirname(fresh)), "escaped"))).toBe(false);
    expect(existsSync(join(fresh, "escaped"))).toBe(false);
  });

  it("refuses an archive without its extension list or a directory", async () => {
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, await buildArchive(base.slice(1)))).rejects.toThrow(
      "The extension state archive has no extensions.json",
    );
    await expect(
      restoreExtensionState(fresh, await buildArchive(base.slice(0, 3))),
    ).rejects.toThrow("The extension state archive has no integrations/");
    expectStateEntries(fresh, []);
  });
});

describe("the committed extension-state archive", () => {
  it("keeps the committed fixture byte for byte", () => {
    expect(sha256(rawFixture())).toBe(PINNED_FIXTURE_DIGEST);
  });

  it("holds the digest of every file it lists", () => {
    for (const entry of fixture()) {
      if (entry.type !== "file") continue;
      expect(sha256(Buffer.from(entry.base64 ?? "", "base64")), entry.path).toBe(entry.sha256);
    }
  });

  it("restores the v1 archive that every later release must read", async () => {
    const archive = await buildArchive(
      fixture().map((entry) => ({
        name: entry.path,
        type: entry.type,
        mode: entry.mode,
        ...(entry.type === "file" ? { contents: Buffer.from(entry.base64 ?? "", "base64") } : {}),
      })),
    );
    const fresh = emptyInfra();
    await expect(restoreExtensionState(fresh, archive)).resolves.toEqual({
      extensions: [
        { id: "demo-ext", version: "1.2.0" },
        { id: "overlay-ext", version: "0.3.0" },
      ],
    });
    const state = agentStatePaths(fresh).directory;
    for (const entry of fixture()) {
      const path = join(state, entry.path);
      if (entry.path === "extensions.json") {
        expect(existsSync(path)).toBe(false);
        continue;
      }
      expect(statSync(path).mode & 0o777, entry.path).toBe(entry.mode);
      if (entry.type === "file") expect(sha256(readFileSync(path)), entry.path).toBe(entry.sha256);
    }
  });

  it("is what the writer produces from the same agent state", async () => {
    const infra = emptyInfra();
    const state = agentStatePaths(infra).directory;
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const directories = fixture().filter((entry) => entry.type === "directory");
    for (const entry of directories) mkdirSync(join(state, entry.path), { mode: 0o700 });
    for (const entry of fixture()) {
      if (entry.type !== "file" || entry.path === "extensions.json") continue;
      writeFileSync(join(state, entry.path), Buffer.from(entry.base64 ?? "", "base64"));
      chmodSync(join(state, entry.path), entry.mode);
    }
    for (const entry of directories) chmodSync(join(state, entry.path), entry.mode);
    await writeExtensionState(infra, out, {
      readInstalledExtensions: async () => [
        { id: "demo-ext", version: "1.2.0" },
        { id: "overlay-ext", version: "0.3.0" },
      ],
    });
    expect(await members(out)).toEqual(
      fixture().map(({ path, type, mode, sha256: digest }) => ({
        path,
        type,
        mode,
        ...(digest === undefined ? {} : { sha256: digest }),
      })),
    );
  });
});
