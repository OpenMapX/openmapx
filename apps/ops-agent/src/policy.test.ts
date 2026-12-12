import { authorizeOpsResources, type OpsOperation } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { describe, expect, it } from "vitest";
import {
  createProductionRegistryResourceClaimer,
  createRegistryResourceClaimer,
  createRegistryResourcePolicy,
  denyAllTrustedOpsData,
} from "./policy";

describe("operation-specific authority policy", () => {
  it("grants a claim to remove a retired service and refuses to start it", async () => {
    const container = {
      serviceId: "old-svc",
      containerId: "c".repeat(64),
      state: "running" as const,
      configHash: null,
      provenance: {
        project: "openmapx",
        composeWorkingDirectory: "/trusted",
        composeConfigFiles: ["/trusted/docker-compose.generated.yml"],
        imageId: `sha256:${"b".repeat(64)}`,
      },
    };
    let containers = [container];
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["motis"],
      retiredServiceIds: new Set(["old-svc"]),
      enabledServiceIds: () => new Set(["motis"]),
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
      ownedServices: { inspectOwnedServices: async () => containers },
    });
    const signal = new AbortController().signal;
    const removal = await claimer.claim(
      { kind: "service.remove", serviceId: "old-svc" },
      "a".repeat(64),
      signal,
    );
    expect(removal?.capability.values.ownedService).toBe(JSON.stringify(container));
    containers = [];
    const withoutContainer = await claimer.claim(
      { kind: "service.remove", serviceId: "old-svc" },
      "b".repeat(64),
      signal,
    );
    expect(withoutContainer).not.toBeNull();
    expect(withoutContainer?.capability.values).toEqual({});
    for (const operation of [
      {
        kind: "service.start",
        serviceId: "old-svc",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
      { kind: "service.stop", serviceId: "old-svc" },
      { kind: "service.remove", serviceId: "unknown" },
    ] as const)
      await expect(claimer.claim(operation, "c".repeat(64), signal)).resolves.toBeNull();
  });

  it("admits a retired service the production authority reports", async () => {
    const claimer = createProductionRegistryResourceClaimer({
      services: [{ serviceId: "motis", enabled: true, isBuiltIn: true }],
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
      ownedServices: { inspectOwnedServices: async () => [] },
      enabledServiceIds: () => new Set(["motis"]),
      loadAuthority: async () => ({
        revisionId: "authority",
        services: [{ serviceId: "motis", enabled: true, isBuiltIn: true }],
        integrationIds: [],
        retiredServiceIds: ["old-svc"],
      }),
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim({ kind: "service.remove", serviceId: "old-svc" }, "a".repeat(64), signal),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "service.remove", serviceId: "other-svc" }, "b".repeat(64), signal),
    ).resolves.toBeNull();
  });

  it("allows removal alone for a deselected community service", async () => {
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["worker"],
      serviceMetadata: [{ serviceId: "worker", isBuiltIn: false, buildable: false }],
      enabledServiceIds: () => new Set(),
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
      ownedServices: { inspectOwnedServices: async () => [] },
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim({ kind: "service.remove", serviceId: "worker" }, "a".repeat(64), signal),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "service.restart", serviceId: "worker" }, "b".repeat(64), signal),
    ).resolves.toBeNull();
  });

  it("deselected owned service retains stop and logs but cannot start", async () => {
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["worker", "ops-agent", "api", "traefik"],
      enabledServiceIds: () => new Set(),
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
      ownedServices: {
        inspectOwnedServices: async () =>
          ["worker", "ops-agent"].map((serviceId) => ({
            serviceId,
            containerId: "a".repeat(64),
            state: "running",
            configHash: null,
            provenance: {
              project: "openmapx",
              composeWorkingDirectory: "/trusted",
              composeConfigFiles: ["/trusted/docker-compose.generated.yml"],
              imageId: `sha256:${"b".repeat(64)}`,
            },
          })),
      },
    });
    const signal = new AbortController().signal;
    for (const kind of ["service.stop", "service.logs", "service.logs.follow"] as const) {
      const operation = { kind, serviceId: "worker", tail: 20, maxDurationSeconds: 1 };
      await expect(claimer.claim(operation, "a".repeat(64), signal)).resolves.not.toBeNull();
    }
    for (const kind of [
      "service.start",
      "service.restart",
      "service.recreate",
      "service.recreateIsolated",
      "service.pull",
      "service.update",
      "service.build",
    ] as const) {
      await expect(
        claimer.claim(
          { kind, serviceId: "worker", expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}` },
          "b".repeat(64),
          signal,
        ),
      ).resolves.toBeNull();
    }
    await expect(
      claimer.claim(
        { kind: "service.logs", serviceId: "ops-agent", tail: 20 },
        "c".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "service.stop", serviceId: "ops-agent" }, "d".repeat(64), signal),
    ).resolves.toBeNull();
    await expect(
      claimer.claim({ kind: "service.stop", serviceId: "unknown" }, "e".repeat(64), signal),
    ).resolves.toBeNull();
  });

  it("uses agent-owned backup authority without consulting caller-published trusted data", async () => {
    const trustedClaims: string[] = [];
    const backupClaims: string[] = [];
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["postgis"],
      integrationIds: [],
      resourceAuthority: {
        allowBackup: async (kind, backupId) => {
          backupClaims.push(`${kind}:${backupId}`);
          return (
            (kind === "backup.create" && backupId === "fresh") ||
            (kind !== "backup.create" && backupId === "present")
          );
        },
      },
      trustedData: {
        claim: async (operation) => {
          trustedClaims.push(operation.kind);
          return null;
        },
      },
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim({ kind: "backup.create", backupId: "fresh" }, "a".repeat(64), signal),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "backup.restore", backupId: "present", serviceIds: ["postgis"] },
        "b".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "backup.delete", backupId: "fresh" }, "c".repeat(64), signal),
    ).resolves.toBeNull();
    await expect(
      claimer.claim(
        { kind: "backup.verify", backupId: "present", level: "integrity" },
        "d".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "backup.verify", backupId: "fresh", level: "integrity" },
        "e".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
    expect(backupClaims).toEqual([
      "backup.create:fresh",
      "backup.restore:present",
      "backup.delete:fresh",
      "backup.verify:present",
      "backup.verify:fresh",
    ]);
    expect(trustedClaims).toEqual([]);
  });

  it("uses independent agent authority for typed data IDs without a caller snapshot", async () => {
    const trustedClaims: string[] = [];
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["valhalla"],
      integrationIds: [],
      resourceAuthority: {
        allowRegion: (_kind, regionId) => regionId === "europe/germany",
        allowCountry: (_kind, countryCode) => ["DE", "AT"].includes(countryCode),
        allowDataType: (dataTypeId) => dataTypeId === "osm",
        allowCatalogRevision: (kind, revisionId) =>
          kind === "data.generateApiKeys" && revisionId === "transitous-fixed-v1",
      },
      trustedData: {
        claim: async (operation) => {
          trustedClaims.push(operation.kind);
          return null;
        },
      },
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim(
        { kind: "data.downloadOsm", regionId: "europe/germany" },
        "a".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "data.update", regionId: "europe/germany", countryCodes: ["DE", "AT"] },
        "h".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "data.update", regionId: "europe/germany", countryCodes: ["ZZ"] },
        "i".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
    await expect(
      claimer.claim(
        { kind: "service.build", serviceId: "valhalla", regionId: "europe/germany" },
        "f".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "services.buildAll", regionId: "europe/germany", failFast: true },
        "g".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "data.clean", dataTypeId: "osm" }, "b".repeat(64), signal),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "data.generateApiKeys", catalogRevisionId: "transitous-fixed-v1" },
        "c".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "data.clean", dataTypeId: "unknown" }, "d".repeat(64), signal),
    ).resolves.toBeNull();
    await expect(
      claimer.claim(
        { kind: "data.overtureSync", regionId: "europe/germany/../../etc" } as never,
        "e".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
    expect(trustedClaims).toEqual([]);
  });

  it("uses agent-owned release and backup authority without a caller snapshot", async () => {
    const trustedClaims: string[] = [];
    const claimer = createRegistryResourceClaimer({
      serviceIds: [],
      integrationIds: [],
      resourceAuthority: {
        allowRelease: (_kind, releaseId) => releaseId === "release-123",
        allowBackup: (_kind, backupId) => backupId === "pre-update-job-1",
      },
      trustedData: {
        claim: async (operation) => {
          trustedClaims.push(operation.kind);
          return null;
        },
      },
    });
    const signal = new AbortController().signal;
    for (const operation of [
      { kind: "release.images.pull", releaseId: "release-123", manifestDigest: "a".repeat(64) },
      { kind: "backup.create", backupId: "pre-update-job-1" },
    ] as const) {
      await expect(claimer.claim(operation, "r".repeat(64), signal)).resolves.not.toBeNull();
    }
    await expect(
      claimer.claim(
        { kind: "release.images.pull", releaseId: "other", manifestDigest: "a".repeat(64) },
        "s".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
    expect(trustedClaims).toEqual([]);
  });

  it("refreshes custom service and integration authority without restarting the agent", async () => {
    let enabled = new Set(["worker"]);
    let authority = {
      revisionId: "authority-initial",
      services: [{ serviceId: "worker", enabled: true, isBuiltIn: true }],
      integrationIds: [] as string[],
    };
    const claimer = createProductionRegistryResourceClaimer({
      services: authority.services,
      integrationIds: authority.integrationIds,
      loadAuthority: async () => authority,
      trustedData: {
        claim: async (operation) =>
          "revisionId" in operation ? { revisionId: operation.revisionId, values: {} } : null,
      },
      enabledServiceIds: () => enabled,
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "community-live",
        },
        "a".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();

    authority = {
      revisionId: "authority-installed",
      services: [
        { serviceId: "worker", enabled: true, isBuiltIn: true },
        { serviceId: "community-live", enabled: true, isBuiltIn: false },
      ],
      integrationIds: ["integration-live"],
    };
    enabled = new Set(["worker", "community-live"]);
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "community-live",
        },
        "b".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    const configClaim = await claimer.claim(
      {
        expectedSourceRevision: "00000000-0000-4000-8000-000000000000",
        coordinatorMode: "require-running" as const,
        expectedCurrentRevisionId: null,
        kind: "integrationConfig.apply",
        integrationId: "integration-live",
        revisionId: `cfg1_${"c".repeat(43)}`,
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      },
      "c".repeat(64),
      signal,
      { role: "api", operationKey: "opk1_authorityRefresh0" },
    );
    expect(configClaim?.capability.values).toEqual({
      authorityRevision: "authority-installed",
    });

    authority = {
      revisionId: "authority-removed",
      services: [{ serviceId: "worker", enabled: true, isBuiltIn: true }],
      integrationIds: [],
    };
    enabled = new Set(["worker"]);
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "community-live",
        },
        "d".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
    await expect(
      claimer.claim(
        {
          expectedSourceRevision: "00000000-0000-4000-8000-000000000000",
          coordinatorMode: "require-running" as const,
          expectedCurrentRevisionId: null,
          kind: "integrationConfig.apply",
          integrationId: "integration-live",
          revisionId: `cfg1_${"e".repeat(43)}`,
          payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        },
        "e".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
  });

  it("refuses a capability that already names an authority revision", async () => {
    const claimer = createProductionRegistryResourceClaimer({
      services: [{ serviceId: "worker", enabled: true, isBuiltIn: true }],
      integrationIds: [],
      loadAuthority: async () => ({
        revisionId: "authority-current",
        services: [{ serviceId: "worker", enabled: true, isBuiltIn: true }],
        integrationIds: [],
      }),
      trustedData: {
        claim: async (operation) => ({
          revisionId: "revisionId" in operation ? operation.revisionId : "invalid",
          values: { authorityRevision: "caller-controlled" },
        }),
      },
    });
    await expect(
      claimer.claim(
        {
          expectedSourceRevision: "00000000-0000-4000-8000-000000000000",
          coordinatorMode: "require-running" as const,
          expectedCurrentRevisionId: null,
          kind: "stack.render",
          revisionId: `cfg1_${"r".repeat(43)}`,
          payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        },
        "a".repeat(64),
        new AbortController().signal,
        { role: "api", operationKey: "opk1_authorityReject00" },
      ),
    ).resolves.toBeNull();
  });

  it("tracks committed generation enable/disable state for lifecycle authority across restart", async () => {
    let enabled = new Set(["worker", "api", "traefik", "ops-agent"]);
    const claimer = createProductionRegistryResourceClaimer({
      services: [
        { serviceId: "worker", enabled: true, isBuiltIn: true },
        { serviceId: "motis", enabled: false, isBuiltIn: true },
        { serviceId: "community-enabled", enabled: true, isBuiltIn: false },
        { serviceId: "community-disabled", enabled: false, isBuiltIn: false },
        { serviceId: "api", enabled: true, isBuiltIn: true },
        { serviceId: "traefik", enabled: true, isBuiltIn: true },
        { serviceId: "ops-agent", enabled: true, isBuiltIn: true },
      ],
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
      enabledServiceIds: () => enabled,
    });
    const signal = new AbortController().signal;
    const operations: OpsOperation[] = [
      {
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
        kind: "service.start",
        serviceId: "worker",
      },
    ];
    for (const operation of operations) {
      await expect(claimer.claim(operation, "a".repeat(64), signal)).resolves.not.toBeNull();
      for (const serviceId of [
        "motis",
        "community-enabled",
        "community-disabled",
        "api",
        "traefik",
        "ops-agent",
      ]) {
        const denied = { ...operation, serviceId } as OpsOperation;
        await expect(claimer.claim(denied, "b".repeat(64), signal)).resolves.toBeNull();
      }
    }
    enabled = new Set(["motis"]);
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "motis",
        },
        "c".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "worker",
        },
        "d".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
    // A reconstructed claimer reads the same recovered generation-owned set.
    const restarted = createProductionRegistryResourceClaimer({
      services: [
        { serviceId: "worker", enabled: true, isBuiltIn: true },
        { serviceId: "motis", enabled: false, isBuiltIn: true },
      ],
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
      enabledServiceIds: () => enabled,
    });
    await expect(
      restarted.claim(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "motis",
        },
        "e".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
  });

  it("excludes every control-plane service from generic lifecycle", async () => {
    const policy = createRegistryResourcePolicy({
      serviceIds: ["worker", ...services.CONTROL_PLANE_SERVICE_IDS],
      integrationIds: [],
      trustedData: denyAllTrustedOpsData,
    });
    await expect(
      authorizeOpsResources(
        {
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
          kind: "service.start",
          serviceId: "worker",
        },
        policy,
      ),
    ).resolves.toBe(true);
    for (const serviceId of services.CONTROL_PLANE_SERVICE_IDS) {
      for (const kind of ["service.restart", "service.stop"] as const)
        await expect(authorizeOpsResources({ kind, serviceId }, policy)).resolves.toBe(false);
      await expect(
        authorizeOpsResources(
          {
            expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
            kind: "service.start",
            serviceId,
          },
          policy,
        ),
      ).resolves.toBe(false);
    }
  });

  it("resolves prepared runs and trusted revisions through authoritative predicates", async () => {
    const sourceOperation = { kind: "motis.primary.promote", preparedRunId: "prepared_1" } as const;
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["motis"],
      integrationIds: ["routing-motis"],
      trustedData: {
        claim: async (operation) =>
          "preparedRunId" in operation && operation.preparedRunId === "prepared_1"
            ? {
                revisionId: "trusted-revision-1",
                values: { preparedPathId: "prepared_1" },
              }
            : null,
      },
    });
    const claim = await claimer.claim(
      sourceOperation,
      "f".repeat(64),
      new AbortController().signal,
    );
    (sourceOperation as { preparedRunId: string }).preparedRunId = "mutated";
    expect(claim).toEqual({
      operation: { kind: "motis.primary.promote", preparedRunId: "prepared_1" },
      fingerprint: "f".repeat(64),
      source: "trusted-data",
      capability: {
        revisionId: "trusted-revision-1",
        values: { preparedPathId: "prepared_1" },
      },
    });
    expect(Object.isFrozen(claim?.operation)).toBe(true);
    await expect(
      claimer.claim(
        { kind: "motis.primary.promote", preparedRunId: "syntactic_only" },
        "e".repeat(64),
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
  });

  it("reapplies registry and never-manage constraints after a trusted complete-operation claim", async () => {
    let sourceCalls = 0;
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["worker", "motis"],
      integrationIds: ["routing-motis"],
      trustedData: {
        claim: async () => {
          sourceCalls += 1;
          return { revisionId: "source-revision-1", values: {} };
        },
      },
    });
    const signal = new AbortController().signal;
    const forbidden: OpsOperation[] = [
      {
        expectedSourceRevision: "00000000-0000-4000-8000-000000000000",
        coordinatorMode: "require-running" as const,
        expectedCurrentRevisionId: null,
        kind: "serviceConfig.apply",
        serviceId: "ops-agent",
        revisionId: "revision_1",
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      },
      {
        kind: "backup.restore",
        backupId: "backup_1",
        serviceIds: ["worker", "traefik"],
      },
      {
        expectedSourceRevision: "00000000-0000-4000-8000-000000000000",
        coordinatorMode: "require-running" as const,
        expectedCurrentRevisionId: null,
        kind: "integrationConfig.apply",
        integrationId: "unregistered-integration",
        revisionId: "revision_1",
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      },
    ];
    for (const operation of forbidden) {
      await expect(claimer.claim(operation, "f".repeat(64), signal)).resolves.toBeNull();
    }
    expect(sourceCalls).toBe(0);
  });

  it("routes extension catalog inspection through the exact trusted model", async () => {
    const claimedKinds: string[] = [];
    const claimer = createRegistryResourceClaimer({
      serviceIds: [],
      integrationIds: [],
      trustedData: {
        claim: async (operation) => {
          claimedKinds.push(operation.kind);
          return { revisionId: "source-revision-1", values: {} };
        },
      },
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim(
        { kind: "feedProxy.validateAndReload", candidateId: "candidate_1" },
        "a".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    expect(claimedKinds).toEqual(["feedProxy.validateAndReload"]);
  });

  it("does not start a trusted read when admission aborts during registry preflight", async () => {
    let sourceCalls = 0;
    const claimer = createRegistryResourceClaimer({
      serviceIds: [],
      integrationIds: [],
      trustedData: {
        claim: async () => {
          sourceCalls += 1;
          return { revisionId: "source-revision-1", values: {} };
        },
      },
    });
    const controller = new AbortController();
    const result = claimer.claim(
      { kind: "feedProxy.validateAndReload", candidateId: "candidate_1" },
      "c".repeat(64),
      controller.signal,
    );
    controller.abort();
    await expect(result).resolves.toBeNull();
    expect(sourceCalls).toBe(0);
  });
});
