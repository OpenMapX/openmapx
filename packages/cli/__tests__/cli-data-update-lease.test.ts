import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { expect, it, vi } from "vitest";
import { ownedServiceHost } from "../../../apps/ops-agent/src/__fixtures__/owned-service-host";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { runCliDataUpdate } from "../src/lib/data-update-command";
import { runningComposeServices } from "../src/lib/docker";

vi.mock("../src/lib/docker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/docker")>()),
  runningComposeServices: vi.fn(),
}));

it.each([false, true])(
  "releases all host update targets when a consumer is running (starts during acquisition: %s)",
  async (race) => {
    const host = await ownedServiceHost({ withCoordinator: true, extraServiceIds: ["osrm"] });
    try {
      vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
      const manifest = join(host.root, "services/osrm/service.json");
      writeFileSync(
        manifest,
        JSON.stringify({
          ...JSON.parse(readFileSync(manifest, "utf8")),
          buildCommand: "openmapx services build osrm",
        }),
      );
      const held: string[][] = [];
      vi.mocked(runningComposeServices).mockImplementation(async () => {
        held.push(heldTargets(host.infraDir));
        return race && held.length === 1 ? [] : ["osrm"];
      });
      const receipts = new Map();
      const transport = createDataManagerTransport({
        baseUrl: "https://synthetic-dm.test",
        fetch: async (url, init) => {
          if (init?.method === "POST") {
            const {
              input,
              delegation: { execution },
            } = JSON.parse(String(init.body));
            const status = {
              id: execution.executionId,
              operationKey: execution.operationKey,
              fingerprint: execution.fingerprint,
              deadlineAt: execution.deadlineAt,
              admittedAt: Date.now(),
              kind: input.kind,
              status: "succeeded",
              publication: "committed",
              progress: 1,
              cancellationRequestedAt: null,
              diagnostics: { tail: [], truncated: false },
              result:
                input.kind === "transit-sync"
                  ? { ...input, sourceRevision: "fixture", finalStatus: "succeeded" }
                  : input.kind === "download-osm"
                    ? { ...input, sizeBytes: 1 }
                    : { ...input, completed: true },
            };
            receipts.set(status.id, status);
            receipts.set(status.operationKey, status);
            return Response.json(status, { status: 202 });
          }
          return Response.json(receipts.get(String(url).split("/").at(-1)));
        },
      });
      await expect(
        runCliDataUpdate({
          transport,
          region: "europe/germany",
          countries: ["DE"],
          failFast: true,
        }),
      ).rejects.toMatchObject({ cause: { message: expect.stringContaining("Refusing to build") } });
      expect(held).toEqual(race ? [[], expect.arrayContaining(["osrm"])] : [[]]);
      expect(heldTargets(host.infraDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetAllMocks();
      rmSync(host.cleanupRoot, { force: true, recursive: true });
    }
  },
);
