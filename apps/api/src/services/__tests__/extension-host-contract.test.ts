import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { services } from "@openmapx/core/server";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  commitGeneration,
  emptyInstance,
  releaseWith,
} from "../../../../../packages/cli/__tests__/helpers/release-helper-instance";
import {
  previewHostExtension,
  reviewHostExtension,
  sendHostExtension,
} from "../../../../../packages/cli/src/lib/extension-host";
import { runHostExtensionCommand } from "../extension-host-command";

const ports = vi.hoisted(() => ({ exec: vi.fn(), admit: vi.fn() }));
// Resolve the Docker client dependency from the workspace that imports it.
const execa = vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  return createRequire(
    new URL("../../../../../packages/cli/package.json", import.meta.url),
  ).resolve("execa");
});
vi.mock(await execa, () => ({ execa: ports.exec }));
vi.mock("../../../../../packages/cli/src/lib/integration-store", () => ({
  IntegrationStore: class {
    async inspect() {
      return { valid: true, integrationId: "demo", manifest: { backend: { entry: "index.js" } } };
    }
  },
}));
vi.mock("../../../../../packages/cli/src/lib/installed-command-container", async (original) => ({
  ...(await original<
    typeof import("../../../../../packages/cli/src/lib/installed-command-container")
  >()),
  installedCommandContainer: async () => "a".repeat(64),
}));
vi.mock("../../db", () => ({ sql: vi.fn() }));
vi.mock("../../db/migration-runner", () => ({ assertCurrentMigrationHead: vi.fn() }));
vi.mock("@openmapx/core/jobs", async (original) => ({
  ...(await original<typeof import("@openmapx/core/jobs")>()),
  assertNoPendingRestoreReplay: vi.fn(),
}));
vi.mock("../osm-query-engine-state", () => ({
  setOsmQueryRegistryReader: vi.fn(),
  recomputeOsmQueryEngineState: vi.fn(),
}));
vi.mock("../extension-host-admission", () => ({
  admitHostExtension: ports.admit,
}));

it("admits repeated CLI requests through the rendered API's strict registry without an agent", async () => {
  const root = emptyInstance();
  try {
    const infra = join(root, "infra/docker");
    services.prepareAgentStores(infra);
    const revision = await commitGeneration(root, releaseWith());
    const file = services.configurationGenerationComposeFile(infra, revision);
    const api = parse(readFileSync(file, "utf8")).services.api;
    expect(api.environment.OPENMAPX_APPLIED_SERVICES.split(",")).toContain("api");
    expect(api.environment).not.toHaveProperty("OPS_AGENT_TOKEN_FILE");
    for (const path of ["api/selection", "ops-agent/community", "ops-agent/extensions"])
      expect(api.volumes).toContainEqual(
        expect.stringContaining(`:/app/infra/docker/state/${path}:ro`),
      );

    vi.stubEnv("OPENMAPX_ROOT_DIR", root);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(services.APPLIED_SERVICES_ENV, api.environment.OPENMAPX_APPLIED_SERVICES);
    ports.exec.mockImplementation(async (_file, args, { input }) => {
      expect(args.at(-1)).toBe("/app/apps/api/dist/extension-host.js");
      const reply = await runHostExtensionCommand(Readable.from([Buffer.from(input)]), "");
      return { stdout: JSON.stringify(reply), exitCode: 0 };
    });
    const target = { id: "example" };
    const extension = { ...target, name: "Example", version: "1.0.0" };
    const digest = "c".repeat(64);
    const resolution = {
      outcome: "resolved",
      installedVersion: null,
      sourceTrust: "community" as const,
      manifest: {
        ...extension,
        platform: "1.0",
        integrations: [
          { id: "demo", artifact: "https://example.test/demo.tar.gz", sha256: digest },
        ],
      },
    };
    const preview = {
      extension,
      sourceTrust: resolution.sourceTrust,
      sourceUrl: null,
      changelog: null,
      code: { backend: true, web: false },
      integrations: [{ id: "demo", sha256: digest, backend: true, web: false }],
      services: [],
      databaseRoles: [],
      missingHostPaths: [],
      providedCapabilities: [],
      settings: [],
      changes: null,
      warnings: [],
      problems: [],
      confirmation: "",
    };
    preview.confirmation = services.extensionReviewFingerprint(resolution, preview);
    for (let i = 0; i < 2; i++)
      ports.admit
        .mockResolvedValueOnce(resolution)
        .mockResolvedValueOnce({ outcome: "preview", preview });
    ports.admit.mockResolvedValueOnce({ outcome: "reconciled" });

    const shown = await previewHostExtension(target);
    const install = await reviewHostExtension(target);
    expect(install.preview.confirmation).toBe(shown.confirmation);
    await expect(
      sendHostExtension({
        action: "reconcile",
        target: { ...target, transactionId: `txn1_${"a".repeat(24)}`, deltas: [] },
      }),
    ).resolves.toEqual({ outcome: "reconciled" });
    expect(ports.admit.mock.calls.map(([request]) => request.action)).toEqual([
      "resolve",
      "preview",
      "resolve",
      "preview",
      "reconcile",
    ]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
