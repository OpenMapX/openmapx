import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  afterValidatedServiceAuthority,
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
