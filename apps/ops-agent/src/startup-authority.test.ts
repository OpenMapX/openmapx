import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProductionRegistryResourceClaimer, denyAllTrustedOpsData } from "./policy";
import {
  afterValidatedServiceAuthority,
  dropRetiredSelectionRoots,
  resolveBootstrapEnabledServiceIds,
} from "./startup-authority";

describe("ops-agent startup authority gate", () => {
  it("performs no registry, journal, queue, or runtime initialization after failed inventory validation", async () => {
    const initialize = vi.fn(async () => undefined);
    await expect(
      afterValidatedServiceAuthority("/trusted/root", initialize, async () => {
        throw new Error("invalid fixed inventory");
      }),
    ).rejects.toThrow("invalid fixed inventory");
    expect(initialize).not.toHaveBeenCalled();
  });

  it("passes the one immutable captured release generation into initialization", async () => {
    const captured: services.ReleaseServiceAuthorityCapture = Object.freeze({
      serviceIds: Object.freeze(["redis"]),
      services: Object.freeze([]),
      digest: `release1_${"a".repeat(43)}`,
    });
    const initialize = vi.fn(
      async (authority: services.ReleaseServiceAuthorityCapture) => authority.digest,
    );
    await expect(
      afterValidatedServiceAuthority("/trusted/root", initialize, async () => captured),
    ).resolves.toBe(captured.digest);
    expect(initialize).toHaveBeenCalledWith(captured);
  });

  it("authorizes exactly the dependency-expanded operator selection before trusted state exists", async () => {
    const rootDir = join(import.meta.dirname, "..", "..", "..");
    const releaseAuthority = await services.captureReleaseServiceAuthority(rootDir);
    const enabled = resolveBootstrapEnabledServiceIds(releaseAuthority.services, {
      source: "default",
      roots: [...services.DEFAULT_SELECTED_SERVICE_IDS],
    });
    expect(enabled.has("api")).toBe(true);
    expect(enabled.has("redis")).toBe(true);
    expect(enabled.has("dawarich-app")).toBe(false);

    const authorityServices = releaseAuthority.services.map((service) => ({
      serviceId: service.manifest.id,
      enabled: enabled.has(service.manifest.id),
      isBuiltIn: true,
    }));
    let trusted: ReadonlySet<string> | null = null;
    const claimer = createProductionRegistryResourceClaimer({
      services: authorityServices,
      trustedData: denyAllTrustedOpsData,
      enabledServiceIds: () => trusted ?? enabled,
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "dawarich-app",
        },
        "a".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();

    trusted = new Set(["dawarich-app"]);
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "dawarich-app",
        },
        "b".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "redis",
        },
        "c".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
  });

  it("expands the exact selection roots instead of manifest enabled defaults", () => {
    const loaded = [
      {
        manifest: {
          id: "selected",
          name: "Selected",
          version: "1.0.0",
          quality: "built-in" as const,
          container: {
            image: "example/selected",
            tag: "1",
            dependsOn: [{ service: "dependency", condition: "service_started" as const }],
          },
        },
        directory: "/trusted/selected",
        isBuiltIn: true,
        enabled: true,
      },
      {
        manifest: {
          id: "dependency",
          name: "Dependency",
          version: "1.0.0",
          quality: "built-in" as const,
          container: { image: "example/dependency", tag: "1" },
        },
        directory: "/trusted/dependency",
        isBuiltIn: true,
        enabled: true,
      },
      {
        manifest: {
          id: "unselected",
          name: "Unselected",
          version: "1.0.0",
          quality: "built-in" as const,
          container: { image: "example/unselected", tag: "1" },
        },
        directory: "/trusted/unselected",
        isBuiltIn: true,
        enabled: true,
      },
    ];
    expect(
      resolveBootstrapEnabledServiceIds(loaded, { source: "file", roots: ["selected"] }),
    ).toEqual(new Set(["selected", "dependency"]));
    expect(() =>
      resolveBootstrapEnabledServiceIds(loaded, { source: "file", roots: ["missing"] }),
    ).toThrow("Service selection rejected");
  });
});

describe("services this release cannot run", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const loaded: services.LoadedService[] = [
    {
      manifest: {
        id: "motis",
        name: "MOTIS",
        version: "1.0.0",
        quality: "built-in",
        container: { image: "example/motis", tag: "1" },
      },
      directory: "/trusted/motis",
      isBuiltIn: true,
      enabled: true,
    },
  ];
  const infra = () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-retired-selection-"));
    roots.push(root);
    return root;
  };

  it("writes the selection without retired services and starts", () => {
    const infraDir = infra();
    services.writeServiceSelectionFile(infraDir, ["motis", "old-svc", "older-svc"]);
    const path = services.serviceSelectionPath(infraDir);
    chmodSync(path, 0o640);
    expect(dropRetiredSelectionRoots(infraDir, new Set(["old-svc", "older-svc"]), {})).toEqual({
      source: "file",
      dropped: ["old-svc", "older-svc"],
    });
    expect(services.readDesiredSelection(infraDir, {})).toEqual({
      source: "file",
      roots: ["motis"],
    });
    expect(statSync(path).mode & 0o777).toBe(0o640);
    const written = statSync(path).mtimeMs;
    expect(dropRetiredSelectionRoots(infraDir, new Set(["old-svc"]), {}).dropped).toEqual([]);
    expect(statSync(path).mtimeMs).toBe(written);
    expect(
      resolveBootstrapEnabledServiceIds(
        loaded,
        services.readDesiredSelection(infraDir, {}),
        new Set(["old-svc", "older-svc"]),
      ),
    ).toEqual(new Set(["motis"]));
  });

  it("never follows a symbolic link in place of the selection", () => {
    const infraDir = infra();
    const elsewhere = join(infraDir, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ selected: ["motis", "old-svc"] }), { mode: 0o600 });
    mkdirSync(join(infraDir, "state", "ops-agent"), { recursive: true });
    symlinkSync(elsewhere, services.serviceSelectionPath(infraDir));
    expect(() => dropRetiredSelectionRoots(infraDir, new Set(["old-svc"]), {})).toThrow(
      "must be a regular file, not a symbolic link",
    );
    expect(JSON.parse(readFileSync(elsewhere, "utf8")).selected).toEqual(["motis", "old-svc"]);
  });

  it("reports but cannot rewrite a selection from the environment", () => {
    const infraDir = infra();
    services.writeServiceSelectionFile(infraDir, ["motis", "old-svc"]);
    const env = { OPENMAPX_ENABLED_SERVICES: "motis,old-svc" };
    expect(dropRetiredSelectionRoots(infraDir, new Set(["old-svc"]), env)).toEqual({
      source: "env",
      dropped: ["old-svc"],
    });
    expect(services.readServiceSelectionFile(infraDir)).toEqual(["motis", "old-svc"]);
    expect(
      resolveBootstrapEnabledServiceIds(
        loaded,
        { source: "env", roots: ["motis", "old-svc"] },
        new Set(["old-svc"]),
      ),
    ).toEqual(new Set(["motis"]));
  });

  it("changes nothing without a selection file", () => {
    const infraDir = infra();
    expect(dropRetiredSelectionRoots(infraDir, new Set(["old-svc"]), {})).toEqual({
      source: "default",
      dropped: [],
    });
    expect(services.readServiceSelectionFile(infraDir)).toBeNull();
  });

  it("boots from the applied generation only for missing roots of a rolled-back install", async () => {
    const infraDir = infra();
    const community = services.agentStatePaths(infraDir).community;
    mkdirSync(community, { recursive: true, mode: 0o700 });
    const repository = "a".repeat(16);
    const record = {
      version: 1,
      repository,
      url: null,
      commit: null,
      extensionId: null,
      manifests: null,
      approvedGrants: {},
      pending: {
        transactionId: `txn1_${"b".repeat(24)}`,
        phase: "rolledBack",
        previous: null,
        next: {
          url: "https://example.org/repo",
          commit: "a".repeat(40),
          extensionId: "test",
          manifests: [{ path: "", sha256: "b".repeat(64) }],
          approvedGrants: { gone: [] },
        },
        recovery: {
          selectionBefore: ["motis"],
          touchedServiceIds: ["gone"],
          previouslyEnabledServiceIds: [],
        },
      },
    } satisfies services.CommunityRepositoryRecord;
    writeFileSync(
      join(community, services.communityRecordFileName(repository)),
      JSON.stringify(record),
      { mode: 0o600 },
    );
    const boot = (...roots: string[]) =>
      resolveBootstrapEnabledServiceIds(loaded, { source: "file", roots }, new Set(), infraDir);
    expect(() => boot("gone")).toThrow("Service selection rejected");
    await services.commitConfigurationGeneration({
      infraDir,
      services: loaded,
      input: {
        domain: "localhost",
        selectedRoots: ["motis"],
        serviceConfigs: [],
        serviceSecrets: [],
      },
    });
    services.writeServiceSelectionFile(infraDir, ["gone"]);
    rmSync(join(infraDir, "state/api/selection/applied.json"));
    await services.initializeConfigurationGenerations(infraDir);
    const { desired } = services.readServiceSelectionView(infraDir);
    expect(boot(...desired.roots)).toEqual(new Set(["motis"]));
    expect(() => boot("gone", "unrelated")).toThrow("Service selection rejected");
    rmSync(join(community, services.communityRecordFileName(repository)));
    expect(() => boot("gone")).toThrow("Service selection rejected");
  });

  it("still rejects a selected service that is neither loaded nor retired", () => {
    expect(() =>
      resolveBootstrapEnabledServiceIds(
        loaded,
        { source: "file", roots: ["motis", "unknown"] },
        new Set(["old-svc"]),
      ),
    ).toThrow("Service selection rejected");
  });
});
