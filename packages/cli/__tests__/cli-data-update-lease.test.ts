import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { expect, it, vi } from "vitest";
import { ownedServiceHost } from "../../../packages/core/src/build-artifacts/__fixtures__/owned-service-host";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { runCliDataUpdate } from "../src/lib/data-update-command";

const native = vi.hoisted(() => vi.fn());
vi.mock("execa", () => ({ execa: native }));

it.each([false, true].flatMap((race) => [0, 1, undefined].map((exitCode) => ({ race, exitCode }))))(
  "releases host targets on a consumer or inspection refusal (after lease: $race, exit: $exitCode)",
  async ({ race, exitCode }) => {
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
      native.mockImplementation(async (command: string, args: string[]) => {
        if (command !== "docker" || !args.includes("ps")) throw Error("Unexpected command");
        held.push(heldTargets(host.infraDir));
        if (race && held.length === 1) return { exitCode: 0, stdout: "unrelated" };
        return { exitCode, stdout: exitCode === 0 ? "unrelated\nosrm" : "" };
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
      for (const [, args] of native.mock.calls)
        expect(args.slice(-3)).toEqual(["ps", "--status=running", "--services"]);
      expect(held).toEqual(race ? [[], expect.arrayContaining(["osrm"])] : [[]]);
      expect(heldTargets(host.infraDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetAllMocks();
      rmSync(host.cleanupRoot, { force: true, recursive: true });
    }
  },
);
