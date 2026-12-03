import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeGrants } from "@openmapx/extension-contracts/grants";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMMUNITY_RECORD_VERSION,
  type CommunityRepositoryRecord,
  communityRecordFileName,
  loadRecordedCommunityServices,
  MAX_COMMUNITY_SERVICES,
  manifestSha256,
  parseCommunityRepositoryRecord,
  readCommunityRepositoryRecord,
  verifyRecordedRepository,
} from "../community-repository-records";
import {
  DEFAULT_EXTENSIONS_SUBNET,
  EXTENSION_PLATFORM_MEMBER_IDS,
  extensionsSubnetCommunityCapacity,
} from "../extension-networks";
import { RELEASE_BUILT_IN_SERVICE_IDS } from "../release-authority-inventory";
import { MAX_BUILT_IN_SERVICES, MAX_STACK_SERVICES } from "../service-limits";
import { writeRecordedRepository } from "./__fixtures__/recorded-repository";

const REPOSITORY = "0123456789abcdef";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function manifest(id: string, image = `registry.example.test/${id}`): string {
  return JSON.stringify({
    id,
    name: id,
    version: "1.0.0",
    platform: "1.0",
    quality: "community",
    container: { image, tag: "1", digest: `sha256:${"a".repeat(64)}`, memory: "256m" },
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-community-records-"));
  roots.push(root);
  const community = join(root, "infra", "docker", "state", "ops-agent", "community");
  const checkout = join(community, REPOSITORY);
  mkdirSync(join(checkout, "svc"), { recursive: true });
  writeFileSync(join(checkout, "svc", "service.json"), manifest("community-one"));
  const digest = (path: string) =>
    manifestSha256(readFileSync(join(checkout, path, "service.json")));
  const record = (
    overrides: Partial<CommunityRepositoryRecord> = {},
  ): CommunityRepositoryRecord => ({
    version: COMMUNITY_RECORD_VERSION,
    repository: REPOSITORY,
    url: "https://example.test/one.git",
    commit: "1".repeat(40),
    extensionId: "one",
    manifests: [{ path: "svc", sha256: digest("svc") }],
    approvedGrants: {},
    pending: null,
    ...overrides,
  });
  const write = (value: unknown, mode = 0o644) =>
    writeFileSync(join(community, communityRecordFileName(REPOSITORY)), JSON.stringify(value), {
      mode,
    });
  return { root, community, checkout, digest, record, write };
}

describe("community repository records", () => {
  it("loads exactly the recorded manifests of each recorded repository", () => {
    const { root, checkout, record, write } = fixture();
    write(record());
    mkdirSync(join(checkout, "unlisted"));
    writeFileSync(join(checkout, "unlisted", "service.json"), manifest("unlisted"));
    const loaded = loadRecordedCommunityServices(root);
    expect(loaded.map(({ service }) => service.manifest.id)).toEqual(["community-one"]);
    expect(loaded[0]?.service).toMatchObject({
      directory: join(checkout, "svc"),
      isBuiltIn: false,
    });
  });

  it("accepts either side of a transaction in progress, or a briefly absent checkout", () => {
    const { checkout, record } = fixture();
    const previous = record();
    writeFileSync(join(checkout, "svc", "service.json"), manifest("community-two"));
    const next = {
      url: "https://example.test/one.git",
      commit: "2".repeat(40),
      extensionId: "one",
      manifests: [{ path: "svc", sha256: manifestSha256(Buffer.from(manifest("community-two"))) }],
      approvedGrants: {},
    };
    const pending = record({
      manifests: previous.manifests,
      pending: {
        transactionId: `txn1_${"a".repeat(24)}`,
        phase: "prepared",
        previous: {
          url: previous.url,
          commit: previous.commit,
          extensionId: previous.extensionId,
          manifests: previous.manifests,
          approvedGrants: previous.approvedGrants,
        },
        next,
        recovery: { selectionBefore: null, touchedServiceIds: [], previouslyEnabledServiceIds: [] },
      },
    });
    expect(
      verifyRecordedRepository(checkout, pending).map(({ service }) => service.manifest.id),
    ).toEqual(["community-two"]);
    writeFileSync(join(checkout, "svc", "service.json"), manifest("community-one"));
    expect(
      verifyRecordedRepository(checkout, pending).map(({ service }) => service.manifest.id),
    ).toEqual(["community-one"]);
    rmSync(checkout, { recursive: true });
    expect(verifyRecordedRepository(checkout, pending)).toEqual([]);
    // Outside a transaction the checkout must be there and match.
    expect(() => verifyRecordedRepository(checkout, previous)).toThrow();
  });

  it("names a recorded service whose ID a built-in service now uses", () => {
    const { root, checkout, digest, record, write } = fixture();
    writeFileSync(join(checkout, "svc", "service.json"), manifest("martin"));
    write(record({ manifests: [{ path: "svc", sha256: digest("svc") }] }));
    expect(() => loadRecordedCommunityServices(root)).toThrow(
      `Community repository ${REPOSITORY} provides service "martin", but a built-in service now uses that ID.`,
    );
  });

  it("refuses records the agent did not write", () => {
    const { community, record, write } = fixture();
    write(record());
    expect(() => readCommunityRepositoryRecord(community, REPOSITORY, 4_242_424)).toThrow(
      `Repository record ${REPOSITORY} is invalid`,
    );
    expect(readCommunityRepositoryRecord(community, "fedcba9876543210")).toBeNull();
  });

  it.each([
    ["an escaping path", { manifests: [{ path: "../outside", sha256: "a".repeat(64) }] }],
    ["a hidden path", { manifests: [{ path: ".git", sha256: "a".repeat(64) }] }],
    ["a deep path", { manifests: [{ path: "a/b/c/d/e", sha256: "a".repeat(64) }] }],
    ["a bad digest", { manifests: [{ path: "svc", sha256: "not-a-digest" }] }],
    [
      "a duplicate path",
      {
        manifests: [
          { path: "svc", sha256: "a".repeat(64) },
          { path: "svc", sha256: "b".repeat(64) },
        ],
      },
    ],
    ["no manifests", { manifests: [] }],
    ["manifests without a commit", { commit: null }],
    ["another version", { version: 2 }],
  ])("rejects a record with %s", (_label, overrides) => {
    const { record } = fixture();
    expect(() => parseCommunityRepositoryRecord({ ...record(), ...overrides }, REPOSITORY)).toThrow(
      `Repository record ${REPOSITORY} is invalid`,
    );
  });

  it("fails closed when a recorded manifest changed or no longer passes the rules", () => {
    const { root, checkout, record, write } = fixture();
    write(record());
    writeFileSync(
      join(checkout, "svc", "service.json"),
      manifest("community-one", "attacker.example.test/one"),
    );
    expect(() => loadRecordedCommunityServices(root)).toThrow(
      `Community repository ${REPOSITORY} no longer matches the service manifests the operations agent recorded when it installed it. Delete infra/docker/state/ops-agent/community/${REPOSITORY} and infra/docker/state/ops-agent/community/.repository-${REPOSITORY}.json, then install its extension again.`,
    );
  });

  it("requires the approved grants of a repository in normal form", () => {
    const f = fixture();
    const parse = (approvedGrants: unknown) =>
      parseCommunityRepositoryRecord({ ...f.record(), approvedGrants }, REPOSITORY);
    expect(parse({ "community-one": ["gpu", "peer-services"] }).approvedGrants).toEqual({
      "community-one": ["gpu", "peer-services"],
    });
    expect(parse({}).approvedGrants).toEqual({});
    for (const value of [
      undefined,
      null,
      ["gpu"],
      { "community-one": ["peer-services", "gpu"] },
      { "community-one": ["gpu", "gpu"] },
      { "community-one": ["root"] },
      { Bad_Id: ["gpu"] },
    ])
      expect(() => parse(value)).toThrow(`Repository record ${REPOSITORY} is invalid`);
  });

  it("requires approved grants on both sides of a pending transaction", () => {
    const f = fixture();
    const source = {
      url: "https://example.test/one.git",
      commit: "2".repeat(40),
      extensionId: "one",
      manifests: [{ path: "svc", sha256: f.digest("svc") }],
    };
    const pending = (next: object) => ({
      transactionId: `txn1_${"a".repeat(24)}`,
      phase: "prepared",
      previous: null,
      next,
      recovery: { selectionBefore: null, touchedServiceIds: [], previouslyEnabledServiceIds: [] },
    });
    const parsed = parseCommunityRepositoryRecord(
      {
        ...f.record(),
        pending: pending({ ...source, approvedGrants: { "community-one": ["gpu"] } }),
      },
      REPOSITORY,
    );
    expect(parsed.pending?.next.approvedGrants).toEqual({ "community-one": ["gpu"] });
    expect(() =>
      parseCommunityRepositoryRecord({ ...f.record(), pending: pending(source) }, REPOSITORY),
    ).toThrow();
  });

  it("holds the largest source three times within the record limit", () => {
    const f = fixture();
    const approvedGrants = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `svc-${i}`,
        normalizeGrants(
          Array.from(
            { length: 64 },
            (_, j) => `host-path:/${String(j).padStart(2, "0")}${"p".repeat(252)}:ro` as const,
          ),
        ),
      ]),
    );
    const manifests = Array.from({ length: 64 }, (_, i) => ({
      path: Array.from({ length: 4 }, () => `${String(i).padStart(2, "0")}${"m".repeat(253)}`).join(
        "/",
      ),
      sha256: "0".repeat(64),
    }));
    const source = {
      url: "https://example.test/one.git",
      commit: "2".repeat(40),
      extensionId: "one",
      manifests,
      approvedGrants,
    };
    f.write({
      ...f.record(),
      ...source,
      pending: {
        transactionId: `txn1_${"a".repeat(24)}`,
        phase: "published",
        previous: source,
        next: source,
        recovery: { selectionBefore: null, touchedServiceIds: [], previouslyEnabledServiceIds: [] },
      },
    });
    expect(
      readCommunityRepositoryRecord(f.community, REPOSITORY)?.pending?.next.approvedGrants,
    ).toEqual(approvedGrants);
  });

  describe("approved grants", () => {
    const plainManifest = JSON.parse(manifest("demo")) as Record<string, unknown>;
    const privilegedManifest = {
      ...plainManifest,
      container: { ...(plainManifest.container as object), privileged: true },
    };
    let rootDir: string;
    beforeEach(() => {
      rootDir = mkdtempSync(join(tmpdir(), "openmapx-community-grants-"));
      roots.push(rootDir);
    });

    it("loads each service with its extension and approved grants", () => {
      writeRecordedRepository(rootDir, {
        extensionId: "demo-ext",
        services: [{ id: "demo", manifest: privilegedManifest }],
        approvedGrants: { demo: ["privileged"] },
      });
      const [loaded] = loadRecordedCommunityServices(rootDir);
      expect(loaded?.service.extension).toEqual({
        id: "demo-ext",
        approvedGrants: ["privileged"],
      });
    });

    it("loads a service whose record approves nothing with an empty list", () => {
      writeRecordedRepository(rootDir, {
        extensionId: "demo-ext",
        services: [{ id: "demo", manifest: plainManifest }],
      });
      expect(loadRecordedCommunityServices(rootDir)[0]?.service.extension).toEqual({
        id: "demo-ext",
        approvedGrants: [],
      });
    });

    it("takes the grants of the pending side when the checkout holds the pending commit", () => {
      const { repository, checkout } = writeRecordedRepository(rootDir, {
        extensionId: "demo-ext",
        services: [{ id: "demo", manifest: plainManifest }],
      });
      const community = join(rootDir, "infra", "docker", "state", "ops-agent", "community");
      const recordPath = join(community, communityRecordFileName(repository));
      const record = JSON.parse(readFileSync(recordPath, "utf8")) as CommunityRepositoryRecord;
      const nextBytes = Buffer.from(JSON.stringify(privilegedManifest));
      writeFileSync(join(checkout, "demo", "service.json"), nextBytes);
      const next = {
        url: record.url as string,
        commit: "2".repeat(40),
        extensionId: "demo-ext",
        manifests: [{ path: "demo", sha256: manifestSha256(nextBytes) }],
        approvedGrants: { demo: ["privileged" as const] },
      };
      writeFileSync(
        recordPath,
        JSON.stringify({
          ...record,
          pending: {
            transactionId: `txn1_${"a".repeat(24)}`,
            phase: "published",
            previous: {
              url: record.url,
              commit: record.commit,
              extensionId: record.extensionId,
              manifests: record.manifests,
              approvedGrants: record.approvedGrants,
            },
            next,
            recovery: {
              selectionBefore: null,
              touchedServiceIds: [],
              previouslyEnabledServiceIds: [],
            },
          },
        }),
      );
      expect(loadRecordedCommunityServices(rootDir)[0]?.service.extension?.approvedGrants).toEqual([
        "privileged",
      ]);
    });

    it("keeps the previous grants while the checkout still holds the previous commit", () => {
      const { repository } = writeRecordedRepository(rootDir, {
        extensionId: "demo-ext",
        services: [{ id: "demo", manifest: plainManifest }],
      });
      const community = join(rootDir, "infra", "docker", "state", "ops-agent", "community");
      const recordPath = join(community, communityRecordFileName(repository));
      const record = JSON.parse(readFileSync(recordPath, "utf8")) as CommunityRepositoryRecord;
      const nextBytes = Buffer.from(JSON.stringify(privilegedManifest));
      writeFileSync(
        recordPath,
        JSON.stringify({
          ...record,
          pending: {
            transactionId: `txn1_${"b".repeat(24)}`,
            phase: "prepared",
            previous: {
              url: record.url,
              commit: record.commit,
              extensionId: record.extensionId,
              manifests: record.manifests,
              approvedGrants: record.approvedGrants,
            },
            next: {
              url: record.url,
              commit: "2".repeat(40),
              extensionId: "demo-ext",
              manifests: [{ path: "demo", sha256: manifestSha256(nextBytes) }],
              approvedGrants: { demo: ["privileged"] },
            },
            recovery: {
              selectionBefore: null,
              touchedServiceIds: [],
              previouslyEnabledServiceIds: [],
            },
          },
        }),
      );
      const [loaded] = loadRecordedCommunityServices(rootDir);
      expect(loaded?.service.manifest.container.privileged).toBeUndefined();
      expect(loaded?.service.extension?.approvedGrants).toEqual([]);
    });
  });

  it("loads nothing without a community directory", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-community-records-empty-"));
    roots.push(root);
    expect(loadRecordedCommunityServices(root)).toEqual([]);
  });
});

describe("how many community services one instance holds", () => {
  it("fits every service listing and the default extensions subnet with the built-ins", () => {
    // Every listing of all services (the services' state, the stack status,
    // a maintenance's containers) holds MAX_STACK_SERVICES entries.
    expect(MAX_COMMUNITY_SERVICES + MAX_BUILT_IN_SERVICES).toBeLessThanOrEqual(MAX_STACK_SERVICES);
    // A /24 less its network, broadcast and gateway addresses and the
    // platform's members of the network.
    const prefix = Number(DEFAULT_EXTENSIONS_SUBNET.split("/")[1]);
    expect(MAX_COMMUNITY_SERVICES).toBeLessThanOrEqual(
      2 ** (32 - prefix) - 3 - EXTENSION_PLATFORM_MEMBER_IDS.length,
    );
    expect(MAX_COMMUNITY_SERVICES).toBe(192);
  });

  it("counts the community services a configured extensions subnet addresses", () => {
    expect(extensionsSubnetCommunityCapacity(DEFAULT_EXTENSIONS_SUBNET)).toBe(251);
    expect(extensionsSubnetCommunityCapacity("10.231.0.0/25")).toBe(123);
    expect(extensionsSubnetCommunityCapacity("10.231.0.0/28")).toBe(11);
    expect(extensionsSubnetCommunityCapacity("10.231.0.0/16")).toBe(65531);
  });

  it("keeps room for every built-in service of this release", () => {
    expect(RELEASE_BUILT_IN_SERVICE_IDS.length).toBeGreaterThan(0);
    expect(RELEASE_BUILT_IN_SERVICE_IDS.length).toBeLessThanOrEqual(MAX_BUILT_IN_SERVICES);
  });
});
