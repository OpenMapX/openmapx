import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseOpsResult } from "@openmapx/core/ops";
import type { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it } from "vitest";
import { classify } from "../../../apps/ops-agent/src/admission";
import { installCommunityRepositoryRuntime } from "../../../apps/ops-agent/src/community-repositories-runtime";
import { createUnavailableRuntime } from "../../../apps/ops-agent/src/runtime";
import { createTrustedConfigurationAuthorityLoader } from "../../../apps/ops-agent/src/trusted-configuration-authority";
import {
  type CommunityRepositoryClone,
  CommunityRepositoryStore,
  communityRepositoryId,
} from "../src/lib/community-repositories";

const URL = "https://github.com/example/community-services";
const REPOSITORY = communityRepositoryId(URL);
const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);
const RECOVERY = {
  selectionBefore: ["postgis"],
  touchedServiceIds: ["community-live"],
  previouslyEnabledServiceIds: [],
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function builtIn(id: string): services.LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `example/${id}`, tag: "1" },
    },
    directory: `/trusted/${id}`,
    isBuiltIn: true,
    enabled: true,
  };
}

function manifest(id: string, version: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    id,
    name: id,
    version,
    platform: "1.0",
    quality: "community",
    container: {
      image: `registry.example.test/${id}`,
      tag: version,
      digest: `sha256:${"a".repeat(64)}`,
      memory: "256m",
    },
    ...overrides,
  });
}

type Snapshot = { commit: string; files: Record<string, string> };

function fixture(
  snapshots: Record<string, Snapshot>,
  hostPathExists?: (source: string) => Promise<boolean>,
) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-community-repositories-"));
  roots.push(root);
  chmodSync(root, 0o755);
  mkdirSync(join(root, "services"), { mode: 0o755 });
  mkdirSync(join(root, "infra", "docker", "state", "ops-agent", "custom-integrations"), {
    recursive: true,
    mode: 0o755,
  });
  const clones: string[] = [];
  const clone: CommunityRepositoryClone = async ({ url, ref, targetDir }) => {
    clones.push(`${url}@${ref}`);
    const snapshot = snapshots[ref];
    if (!snapshot) throw new Error(`unknown ref ${ref}`);
    for (const [path, contents] of Object.entries(snapshot.files)) {
      mkdirSync(dirname(join(targetDir, path)), { recursive: true, mode: 0o775 });
      writeFileSync(join(targetDir, path), contents, { mode: 0o664 });
    }
    return { directory: targetDir, commit: snapshot.commit };
  };
  const loadAuthority = createTrustedConfigurationAuthorityLoader({
    rootDir: root,
    builtInServices: [builtIn("postgis")],
  });
  const store = new CommunityRepositoryStore({
    rootDir: root,
    uid: process.geteuid?.() ?? 0,
    loadAuthority,
    clone,
    ...(hostPathExists ? { hostPathExists } : {}),
  });
  const community = join(root, "infra", "docker", "state", "ops-agent", "community");
  return { root, community, store, loadAuthority, clones };
}

const signal = () => new AbortController().signal;
const firstSnapshot = {
  commit: FIRST,
  files: { "services/live/service.json": manifest("community-live", "1.0.0") },
};
const secondSnapshot = {
  commit: SECOND,
  files: { "services/live/service.json": manifest("community-live", "2.0.0") },
};

function publish(store: CommunityRepositoryStore, commit: string, extensionId = "live-bundle") {
  return store.publish(
    {
      kind: "serviceRepository.publish",
      url: URL,
      commit,
      extensionId,
      recovery: RECOVERY,
      serviceIds: ["community-live"],
      approvedGrants: {},
    },
    signal(),
  );
}

type PublishOperation = Parameters<CommunityRepositoryStore["publish"]>[0];

function publishOperation(
  overrides: Pick<PublishOperation, "serviceIds" | "approvedGrants"> & Partial<PublishOperation>,
): PublishOperation {
  return {
    kind: "serviceRepository.publish",
    url: URL,
    commit: FIRST,
    extensionId: "live-bundle",
    recovery: RECOVERY,
    ...overrides,
  };
}

/** A store whose repository holds `files` at commit FIRST. */
function storeWith(files: Record<string, string>) {
  return fixture({ [FIRST]: { commit: FIRST, files }, HEAD: { commit: FIRST, files } }).store;
}

function privilegedManifest(id: string, version = "1.0.0"): string {
  const parsed = JSON.parse(manifest(id, version)) as { container: Record<string, unknown> };
  return JSON.stringify({ ...parsed, container: { ...parsed.container, privileged: true } });
}

function installedVersion(community: string): string {
  return JSON.parse(
    readFileSync(join(community, REPOSITORY, "services", "live", "service.json"), "utf8"),
  ).version;
}

describe("community repository store", () => {
  it("reports the requested host directories the host does not have", async () => {
    const asked: string[] = [];
    const { store } = fixture(
      {
        HEAD: {
          commit: FIRST,
          files: {
            "services/live/service.json": manifest("community-live", "1.0.0", {
              requests: {
                hostPaths: [
                  { source: "/srv/present", target: "/a", readOnly: true },
                  { source: "/srv/missing", target: "/b", readOnly: false },
                ],
              },
            }),
          },
        },
      },
      async (source) => {
        asked.push(source);
        return source === "/srv/present";
      },
    );
    const inspected = await store.inspect(
      { kind: "serviceRepository.inspect", url: URL },
      signal(),
    );
    expect(inspected).toMatchObject({ valid: true, missingHostPaths: ["/srv/missing"] });
    expect(asked).toEqual(["/srv/missing", "/srv/present"]);
  });

  it("inspects a repository without installing it and explains problems", async () => {
    const { store, community } = fixture({
      HEAD: firstSnapshot,
      broken: {
        commit: SECOND,
        files: {
          "a/service.json": manifest("postgis", "1.0.0"),
          "b/service.json": manifest("unpinned", "1.0.0", {
            container: { image: "registry.example.test/unpinned", tag: "1", memory: "256m" },
          }),
        },
      },
    });

    const inspected = await store.inspect(
      { kind: "serviceRepository.inspect", url: URL },
      signal(),
    );
    expect(inspected).toMatchObject({
      url: URL,
      repository: REPOSITORY,
      commit: FIRST,
      valid: true,
      problems: [],
      services: [{ path: "services/live", manifest: { id: "community-live" } }],
    });

    const broken = await store.inspect(
      { kind: "serviceRepository.inspect", url: URL, ref: "broken" },
      signal(),
    );
    expect(broken.valid).toBe(false);
    expect(broken.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must pin its container image by sha256 digest"),
        'a/service.json: Id "postgis" is reserved by OpenMapX',
      ]),
    );
    // Nothing was installed and no staging clone remains.
    expect(readdirSync(community)).toEqual([]);
  });

  it("refuses a service ID another community repository already installed", async () => {
    const { store, community } = fixture({
      [FIRST]: firstSnapshot,
      clash: {
        commit: SECOND,
        files: { "service.json": manifest("community-live", "9.0.0") },
      },
    });
    await publish(store, FIRST);
    const other = "https://github.com/example/other-services";

    const inspected = await store.inspect(
      { kind: "serviceRepository.inspect", url: other, ref: "clash" },
      signal(),
    );
    expect(inspected.valid).toBe(false);
    expect(inspected.problems).toEqual([
      'Service id "community-live" is already used by another service',
    ]);
    expect(readdirSync(community).filter((entry) => !entry.startsWith("."))).not.toContain(
      communityRepositoryId(other),
    );
  });

  it("refuses manifests too large for the installed-services report", async () => {
    const large = {
      commit: FIRST,
      files: Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `s${index}/service.json`,
          manifest(`large-${index}`, "1.0.0", { description: "x".repeat(250_000) }),
        ]),
      ),
    };
    const { store, community } = fixture({ HEAD: large, [FIRST]: large });

    const inspected = await store.inspect(
      { kind: "serviceRepository.inspect", url: URL },
      signal(),
    );
    expect(inspected.valid).toBe(false);
    expect(inspected.problems).toEqual([
      `Installed community service manifests would exceed ${768 * 1024} bytes`,
    ]);
    expect(inspected.services).toEqual([]);
    await expect(publish(store, FIRST)).rejects.toThrow("could not be installed");
    expect(readdirSync(community)).toEqual([]);
  });

  it("falls back to the inspected ref when the host refuses a bare commit", async () => {
    const { store, clones } = fixture({ v1: firstSnapshot, v2: secondSnapshot });
    const viaRef = (ref: string) =>
      store.publish(
        {
          kind: "serviceRepository.publish",
          url: URL,
          commit: FIRST,
          ref,
          extensionId: "live-bundle",
          recovery: RECOVERY,
          serviceIds: ["community-live"],
          approvedGrants: {},
        },
        signal(),
      );

    // The ref has moved on since the inspection: refused.
    await expect(viaRef("v2")).rejects.toThrow("could not be installed");
    await expect(viaRef("v1")).resolves.toMatchObject({ commit: FIRST });
    expect(clones).toEqual([`${URL}@${FIRST}`, `${URL}@v2`, `${URL}@${FIRST}`, `${URL}@v1`]);
  });

  it("refuses to adopt a checkout no extension installed", async () => {
    const { store, community } = fixture({ [FIRST]: firstSnapshot });
    mkdirSync(join(community, REPOSITORY, "services", "live"), { recursive: true, mode: 0o755 });
    writeFileSync(
      join(community, REPOSITORY, "services", "live", "service.json"),
      manifest("community-live", "0.9.0"),
    );

    await expect(publish(store, FIRST)).rejects.toThrow("belongs to another extension");
    await expect(
      store.remove({
        kind: "serviceRepository.remove",
        repository: REPOSITORY,
        extensionId: "live-bundle",
      }),
    ).rejects.toThrow("belongs to another extension");
    expect(readdirSync(community)).toEqual([REPOSITORY]);
  });

  it("lists each installed service with its extension and approved grants", async () => {
    const { store } = fixture({ [FIRST]: firstSnapshot });
    await publish(store, FIRST, "demo-ext");
    expect((await store.list()).services[0]).toMatchObject({
      extensionId: "demo-ext",
      approvedGrants: [],
    });
  });

  it("registers only the declared services of a repository", async () => {
    const store = storeWith({
      "a/service.json": manifest("alpha", "1.0.0"),
      "b/service.json": manifest("beta", "1.0.0"),
    });
    const published = await store.publish(
      publishOperation({ serviceIds: ["alpha"], approvedGrants: {} }),
      signal(),
    );
    expect(published.serviceIds).toEqual(["alpha"]);
    expect((await store.list()).services.map((service) => service.manifest.id)).toEqual(["alpha"]);
  });

  it("ignores an invalid manifest of a service the extension does not declare", async () => {
    const store = storeWith({
      "a/service.json": manifest("alpha", "1.0.0"),
      "b/service.json": "{ not json",
      "c/service.json": manifest("unpinned", "1.0.0", {
        container: { image: "registry.example.test/unpinned", tag: "1", memory: "256m" },
      }),
    });
    await expect(
      store.publish(publishOperation({ serviceIds: ["alpha"], approvedGrants: {} }), signal()),
    ).resolves.toBeDefined();
  });

  it("inspects only the named services of a repository", async () => {
    const store = storeWith({
      "a/service.json": manifest("alpha", "1.0.0"),
      "b/service.json": "{ not json",
    });
    const named = await store.inspect(
      { kind: "serviceRepository.inspect", url: URL, serviceIds: ["alpha"] },
      signal(),
    );
    expect(named).toMatchObject({
      valid: true,
      problems: [],
      services: [{ path: "a", manifest: { id: "alpha" } }],
    });
    const all = await store.inspect({ kind: "serviceRepository.inspect", url: URL }, signal());
    expect(all.problems).toEqual(["b/service.json is not valid UTF-8 JSON"]);
  });

  it("refuses a declared service the repository does not hold", async () => {
    const store = storeWith({ "a/service.json": manifest("alpha", "1.0.0") });
    await expect(
      store.publish(
        publishOperation({ serviceIds: ["alpha", "gamma"], approvedGrants: {} }),
        signal(),
      ),
    ).rejects.toThrow("could not be installed");
  });

  it("refuses a publish whose approved grants differ from the derived ones", async () => {
    const store = storeWith({ "a/service.json": privilegedManifest("alpha") });
    await expect(
      store.publish(publishOperation({ serviceIds: ["alpha"], approvedGrants: {} }), signal()),
    ).rejects.toThrow("could not be installed");
    await expect(
      store.publish(
        publishOperation({
          serviceIds: ["alpha"],
          approvedGrants: { alpha: ["gpu", "privileged"] },
        }),
        signal(),
      ),
    ).rejects.toThrow("could not be installed");
    await expect(
      store.publish(
        publishOperation({ serviceIds: ["alpha"], approvedGrants: { alpha: ["privileged"] } }),
        signal(),
      ),
    ).resolves.toBeDefined();
  });

  it("records the approved grants and restores the previous ones on rollback", async () => {
    const { store, community } = fixture({
      [FIRST]: { commit: FIRST, files: { "a/service.json": manifest("alpha", "1.0.0") } },
      [SECOND]: {
        commit: SECOND,
        files: { "a/service.json": privilegedManifest("alpha", "2.0.0") },
      },
    });
    const first = await store.publish(
      publishOperation({ serviceIds: ["alpha"], approvedGrants: {} }),
      signal(),
    );
    await store.settle({
      kind: "serviceRepository.settle",
      repository: first.repository,
      transactionId: first.transactionId,
      outcome: "commit",
    });
    const second = await store.publish(
      publishOperation({
        commit: SECOND,
        serviceIds: ["alpha"],
        approvedGrants: { alpha: ["privileged"] },
      }),
      signal(),
    );
    expect((await store.list()).services[0]?.approvedGrants).toEqual(["privileged"]);
    const record = JSON.parse(
      readFileSync(join(community, `.repository-${REPOSITORY}.json`), "utf8"),
    );
    expect(record.approvedGrants).toEqual({ alpha: ["privileged"] });
    expect(record.pending.previous.approvedGrants).toEqual({});
    await store.settle({
      kind: "serviceRepository.settle",
      repository: second.repository,
      transactionId: second.transactionId,
      outcome: "rollback",
    });
    const restored = (await store.list()).services[0];
    expect(restored?.manifest.version).toBe("1.0.0");
    expect(restored?.approvedGrants).toEqual([]);
    const rolledBack = JSON.parse(
      readFileSync(join(community, `.repository-${REPOSITORY}.json`), "utf8"),
    );
    expect(rolledBack.approvedGrants).toEqual({});
    expect(rolledBack.pending.phase).toBe("rolledBack");
    expect(rolledBack.pending.next.approvedGrants).toEqual({ alpha: ["privileged"] });
  });

  it("installs a commit, keeps the previous checkout until commit, then drops it", async () => {
    const { store, community, loadAuthority } = fixture({
      [FIRST]: firstSnapshot,
      [SECOND]: secondSnapshot,
    });

    const first = await publish(store, FIRST);
    expect(first).toMatchObject({
      repository: REPOSITORY,
      commit: FIRST,
      serviceIds: ["community-live"],
    });
    expect((await loadAuthority()).services.map((service) => service.manifest.id).sort()).toEqual([
      "community-live",
      "postgis",
    ]);
    const listed = await store.list();
    expect(listed.repositories).toEqual([
      {
        repository: REPOSITORY,
        url: URL,
        commit: FIRST,
        extensionId: "live-bundle",
        pending: {
          transactionId: first.transactionId,
          phase: "published",
          previousCommit: null,
          recovery: RECOVERY,
        },
      },
    ]);
    expect(listed.services).toEqual([
      expect.objectContaining({
        repository: REPOSITORY,
        manifest: expect.objectContaining({ id: "community-live" }),
      }),
    ]);
    await expect(
      store.settle({
        kind: "serviceRepository.settle",
        repository: REPOSITORY,
        transactionId: first.transactionId,
        outcome: "commit",
      }),
    ).resolves.toEqual({ repository: REPOSITORY, outcome: "commit", changed: true });

    const second = await publish(store, SECOND);
    expect(installedVersion(community)).toBe("2.0.0");
    expect(existsSync(join(community, `.backup-${REPOSITORY}-${second.transactionId}`))).toBe(true);
    expect((await store.list()).repositories[0]?.pending?.previousCommit).toBe(FIRST);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: second.transactionId,
      outcome: "commit",
    });
    expect(readdirSync(community).sort()).toEqual([`.repository-${REPOSITORY}.json`, REPOSITORY]);
    expect((await store.list()).repositories[0]).toMatchObject({ commit: SECOND, pending: null });
    // The record pins the published manifest by digest; changed bytes are refused.
    const installed = join(community, REPOSITORY, "services", "live", "service.json");
    const record = JSON.parse(
      readFileSync(join(community, `.repository-${REPOSITORY}.json`), "utf8"),
    ) as { version: number; manifests: unknown };
    expect(record).toMatchObject({
      version: 1,
      manifests: [
        {
          path: "services/live",
          sha256: createHash("sha256").update(readFileSync(installed)).digest("hex"),
        },
      ],
    });
    const published = readFileSync(installed);
    writeFileSync(installed, manifest("community-live", "9.9.9"));
    await expect(loadAuthority()).rejects.toThrow("Trusted configuration authority rejected");
    writeFileSync(installed, published);
    // Settling the same transaction again changes nothing.
    await expect(
      store.settle({
        kind: "serviceRepository.settle",
        repository: REPOSITORY,
        transactionId: second.transactionId,
        outcome: "rollback",
      }),
    ).resolves.toMatchObject({ changed: false });
  });

  it("rolls an update back to the previous checkout and a new install back to nothing", async () => {
    const { store, community } = fixture({ [FIRST]: firstSnapshot, [SECOND]: secondSnapshot });
    const first = await publish(store, FIRST);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: first.transactionId,
      outcome: "commit",
    });

    const update = await publish(store, SECOND);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: update.transactionId,
      outcome: "rollback",
    });
    expect(installedVersion(community)).toBe("1.0.0");
    // The recovery note stays until the API releases it, and blocks changes.
    expect((await store.list()).repositories[0]).toMatchObject({
      commit: FIRST,
      pending: { transactionId: update.transactionId, phase: "rolledBack", recovery: RECOVERY },
    });
    await expect(publish(store, SECOND)).rejects.toThrow("Operations service is busy");
    // An agent restart keeps the note.
    await store.recover();
    expect((await store.list()).repositories[0]?.pending?.phase).toBe("rolledBack");
    await expect(
      store.settle({
        kind: "serviceRepository.settle",
        repository: REPOSITORY,
        transactionId: update.transactionId,
        outcome: "commit",
      }),
    ).rejects.toThrow("could not be installed");
    await expect(
      store.settle({
        kind: "serviceRepository.settle",
        repository: REPOSITORY,
        transactionId: update.transactionId,
        outcome: "rollback",
      }),
    ).resolves.toMatchObject({ changed: false });
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: update.transactionId,
      outcome: "release",
    });
    expect((await store.list()).repositories[0]).toMatchObject({ commit: FIRST, pending: null });

    await store.remove(
      {
        kind: "serviceRepository.remove",
        repository: REPOSITORY,
        extensionId: "live-bundle",
      },
      signal(),
      { inspectOwnedServices: async () => [] },
    );
    const fresh = await publish(store, SECOND);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: fresh.transactionId,
      outcome: "rollback",
    });
    expect(readdirSync(community)).toEqual([`.repository-${REPOSITORY}.json`]);
    expect((await store.list()).repositories).toEqual([
      expect.objectContaining({
        url: null,
        extensionId: null,
        pending: expect.objectContaining({ phase: "rolledBack" }),
      }),
    ]);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: fresh.transactionId,
      outcome: "release",
    });
    expect(readdirSync(community)).toEqual([]);
  });

  it("refuses changes while a transaction is pending or from another extension", async () => {
    const { store } = fixture({ [FIRST]: firstSnapshot, [SECOND]: secondSnapshot });
    const first = await publish(store, FIRST);
    const busy = publish(store, SECOND);
    await expect(busy).rejects.toThrow("Operations service is busy");
    await expect(busy.catch(classify)).resolves.toEqual({ errorClass: "busy", statusCode: 409 });
    await expect(
      store.remove({
        kind: "serviceRepository.remove",
        repository: REPOSITORY,
        extensionId: "live-bundle",
      }),
    ).rejects.toThrow("Operations service is busy");
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: first.transactionId,
      outcome: "commit",
    });
    await expect(publish(store, SECOND, "other-bundle")).rejects.toThrow(
      "The repository belongs to another extension",
    );
    await expect(
      store.remove({
        kind: "serviceRepository.remove",
        repository: REPOSITORY,
        extensionId: "other-bundle",
      }),
    ).rejects.toThrow("The repository belongs to another extension");
    await expect(
      store.remove(
        {
          kind: "serviceRepository.remove",
          repository: REPOSITORY,
          extensionId: "live-bundle",
        },
        signal(),
        { inspectOwnedServices: async () => [] },
      ),
    ).resolves.toEqual({ repository: REPOSITORY, removed: true });
  });

  it("installs nothing when the fetched commit or its services do not match", async () => {
    const { store, community } = fixture({
      [FIRST]: { ...firstSnapshot, commit: SECOND },
      [SECOND]: {
        commit: SECOND,
        files: { "service.json": manifest("postgis", "1.0.0") },
      },
    });
    await expect(publish(store, FIRST)).rejects.toThrow("The repository could not be installed");
    await expect(publish(store, SECOND)).rejects.toThrow("The repository could not be installed");
    expect(readdirSync(community)).toEqual([]);
  });

  it("recovers an interrupted transaction and drops staging and orphaned backups", async () => {
    const { store, community, root, loadAuthority } = fixture({
      [FIRST]: firstSnapshot,
      [SECOND]: secondSnapshot,
    });
    const first = await publish(store, FIRST);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: first.transactionId,
      outcome: "commit",
    });
    // Simulate a crash after both renames but before the record was marked
    // published: the new checkout is live, the backup holds the old one.
    const update = await publish(store, SECOND);
    const recordPath = join(community, `.repository-${REPOSITORY}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    writeFileSync(
      recordPath,
      JSON.stringify({
        ...record,
        commit: FIRST,
        pending: { ...record.pending, phase: "prepared" },
      }),
    );
    mkdirSync(join(community, `.stage-${"c".repeat(24)}`), { mode: 0o755 });
    const orphan = join(community, `.backup-${REPOSITORY}-txn1_${"d".repeat(24)}`);
    mkdirSync(orphan, { mode: 0o755 });

    const restarted = new CommunityRepositoryStore({
      rootDir: root,
      uid: process.geteuid?.() ?? 0,
      loadAuthority,
    });
    await restarted.recover();
    expect(installedVersion(community)).toBe("1.0.0");
    expect(readdirSync(community).sort()).toEqual([`.repository-${REPOSITORY}.json`, REPOSITORY]);
    expect((await restarted.list()).repositories[0]).toMatchObject({
      commit: FIRST,
      pending: null,
    });
    expect(update.transactionId).not.toBe(first.transactionId);
  });

  it("keeps a published transaction for the API to settle after a restart", async () => {
    const { store, community, root, loadAuthority } = fixture({ [FIRST]: firstSnapshot });
    const first = await publish(store, FIRST);
    const restarted = new CommunityRepositoryStore({
      rootDir: root,
      uid: process.geteuid?.() ?? 0,
      loadAuthority,
    });
    await restarted.recover();
    expect((await restarted.list()).repositories[0]?.pending?.transactionId).toBe(
      first.transactionId,
    );
    expect(installedVersion(community)).toBe("1.0.0");
  });
});

describe("a repository this release cannot run", () => {
  const container = (serviceId: string) => ({
    serviceId,
    containerId: "c".repeat(64),
    state: "running" as const,
    configHash: null,
    provenance: {
      project: "openmapx",
      composeWorkingDirectory: "/trusted",
      composeConfigFiles: ["/trusted/docker-compose.generated.yml"],
      imageId: `sha256:${"b".repeat(64)}`,
    },
  });
  /** Installs FIRST, then rewrites its manifest and record as if a later protocol had been recorded. */
  async function retiredRepository(snapshots: Record<string, Snapshot> = {}) {
    const f = fixture({ [FIRST]: firstSnapshot, [SECOND]: secondSnapshot, ...snapshots });
    const published = await publish(f.store, FIRST);
    await f.store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: published.transactionId,
      outcome: "commit",
    });
    const bytes = Buffer.from(manifest("community-live", "1.0.0", { platform: "9.0" }));
    writeFileSync(join(f.community, REPOSITORY, "services", "live", "service.json"), bytes);
    const recordPath = join(f.community, `.repository-${REPOSITORY}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    record.manifests = [
      { path: "services/live", sha256: createHash("sha256").update(bytes).digest("hex") },
    ];
    writeFileSync(recordPath, JSON.stringify(record));
    return f;
  }

  it("refuses to remove a set-aside repository while its container exists, and removes it afterwards", async () => {
    const { store, community } = await retiredRepository();
    expect((await store.list()).incompatible).toEqual([
      {
        repository: REPOSITORY,
        serviceId: "community-live",
        extensionId: "live-bundle",
        requiredPlatform: "9.0",
        reason: "platform",
        hasContainer: true,
      },
    ]);
    const runtime = createUnavailableRuntime();
    let containers = [container("community-live")];
    installCommunityRepositoryRuntime(runtime, store, {
      inspectOwnedServices: async () => containers,
    });
    const remove = {
      kind: "serviceRepository.remove",
      repository: REPOSITORY,
      extensionId: "live-bundle",
    } as const;
    const context = { signal: signal() } as Parameters<
      (typeof runtime)["serviceRepository.remove"]
    >[1];
    await expect(runtime["serviceRepository.remove"](remove, context)).rejects.toThrow(
      "Owned containers require cleanup before repository removal",
    );
    containers = [];
    await expect(runtime["serviceRepository.remove"](remove, context)).resolves.toEqual({
      repository: REPOSITORY,
      removed: true,
    });
    expect(existsSync(join(community, REPOSITORY))).toBe(false);
    expect((await store.list()).incompatible).toEqual([]);
  });

  it("loads a set-aside repository again after a compatible commit is published, and survives a rollback", async () => {
    const { store, loadAuthority } = await retiredRepository();
    const update = await publish(store, SECOND);
    let listed = await store.list();
    expect(listed.incompatible).toEqual([]);
    expect(listed.services.map((service) => service.manifest.id)).toEqual(["community-live"]);
    await store.settle({
      kind: "serviceRepository.settle",
      repository: REPOSITORY,
      transactionId: update.transactionId,
      outcome: "rollback",
    });
    listed = await store.list();
    expect(listed.services).toEqual([]);
    expect(listed.incompatible.map((entry) => entry.serviceId)).toEqual(["community-live"]);
    expect((await loadAuthority()).retiredServices).toMatchObject([
      { serviceId: "community-live", repository: REPOSITORY },
    ]);
  });

  it("counts a set-aside service as taken by another repository", async () => {
    const { store } = await retiredRepository({
      clash: { commit: SECOND, files: { "service.json": manifest("community-live", "9.0.0") } },
    });
    const inspected = await store.inspect(
      {
        kind: "serviceRepository.inspect",
        url: "https://github.com/example/other-services",
        ref: "clash",
      },
      signal(),
    );
    expect(inspected.problems).toEqual([
      'Service id "community-live" is already used by another service',
    ]);
  });

  it("reports retired services with their container state", async () => {
    const { store } = await retiredRepository();
    const runtime = createUnavailableRuntime();
    let failing = false;
    let containers: ReturnType<typeof container>[] = [container("community-live")];
    installCommunityRepositoryRuntime(runtime, store, {
      inspectOwnedServices: async () => {
        if (failing) throw new Error("Owned service inventory unavailable");
        return containers;
      },
    });
    const inspect = () =>
      runtime["communityServices.inspect"]({ kind: "communityServices.inspect" }, {
        signal: signal(),
      } as Parameters<(typeof runtime)["communityServices.inspect"]>[1]);
    const result = await inspect();
    expect(parseOpsResult("communityServices.inspect", result)).toEqual(result);
    expect(result.incompatible).toEqual([
      {
        repository: REPOSITORY,
        serviceId: "community-live",
        extensionId: "live-bundle",
        requiredPlatform: "9.0",
        reason: "platform",
        hasContainer: true,
      },
    ]);
    containers = [];
    expect((await inspect()).incompatible[0]?.hasContainer).toBe(false);
    failing = true;
    expect((await inspect()).incompatible[0]?.hasContainer).toBe(true);
  });
});
