import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withLoopbackServer } from "../../__tests__/helpers/loopback-server.js";
import type { DataExecutionContext } from "../jobs/execution/runtime.js";
import { withDataExecutionScope } from "../jobs/execution/worker-scope.js";
import { requestTrafficMaintenance, trafficRequestState } from "../jobs/traffic/maintenance.js";
import * as atomic from "../utils/atomic-write.js";

let graph: string;
const generation = "a".repeat(64);
function context(fingerprint = "b".repeat(64)) {
  return {
    execution: { fingerprint, deadlineAt: Date.now() + 60000 },
    targetAuthority: {},
    record: async () => ({ input: { kind: "traffic-maintenance" } }),
    assertForward: async () => {},
    signal: AbortSignal.timeout(10000),
  } as unknown as DataExecutionContext;
}
beforeEach(async () => {
  graph = await mkdtemp(join(tmpdir(), "watchdog-requests-"));
  vi.stubEnv("TRAFFIC_TAR_PATH", join(graph, "traffic.tar"));
  await writeFile(join(graph, "traffic-engine.json"), "{}");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(graph, { recursive: true, force: true });
});
it("rejoins the same request, requiring the matching result, released fence, serving status and current generation", async () => {
  let healthy = false;
  await withLoopbackServer(
    (_request, response) => {
      response.writeHead(healthy ? 200 : 503);
      response.end();
    },
    async (url) => {
      vi.stubEnv("TRAFFIC_VALHALLA_URL", url);
      const owner = context();
      const submit = () =>
        withDataExecutionScope(owner, () => requestTrafficMaintenance({ plan: "rebuild-extract" }));
      const waiting = submit();
      const request = join(graph, ".traffic-request.json");
      await vi.waitFor(() => readFile(request, "utf8"));
      const original = await readFile(request, "utf8");
      const { operationId, deadlineAt } = JSON.parse(original);
      expect(deadlineAt).toBeGreaterThan(Date.now());
      expect(deadlineAt).toBeLessThan(owner.execution.deadlineAt);
      await writeFile(
        join(graph, ".traffic-result.json"),
        JSON.stringify({ operationId: "c".repeat(64), ok: true, graphGeneration: generation }),
      );
      expect(await trafficRequestState(owner)).toBe("pending");
      await expect(
        withDataExecutionScope(context("d".repeat(64)), () =>
          requestTrafficMaintenance({ plan: "rebuild-extract" }),
        ),
      ).rejects.toThrow("Unfinished");
      const resumed = submit();
      const fence = join(graph, ".traffic-maintenance.json");
      await writeFile(fence, original);
      await writeFile(
        join(graph, ".traffic-result.json"),
        JSON.stringify({ operationId, ok: true, graphGeneration: generation }),
      );
      expect(await trafficRequestState(owner)).toBe("pending");
      await rm(fence);
      expect(await trafficRequestState(owner)).toBe("pending");
      await writeFile(
        join(graph, "traffic-generations.json"),
        JSON.stringify({
          schemaVersion: 1,
          graphGeneration: generation,
          waysToEdgesGeneration: generation,
          extractGeneration: generation,
          completedAt: new Date().toISOString(),
        }),
      );
      healthy = true;
      expect(await Promise.all([waiting, resumed])).toEqual([{ changed: true }, { changed: true }]);
      expect(await readFile(request, "utf8")).toBe(original);
      await rm(join(graph, "traffic-generations.json"));
      expect(await trafficRequestState(owner)).toBe("failed");
    },
  );
});
it("does not publish prepared rows without a verified way map from this execution", async () => {
  await expect(
    withDataExecutionScope(context(), () =>
      requestTrafficMaintenance({
        plan: "apply-predicted-and-rebuild",
        preparedGeneration: "22222222-2222-4222-8222-222222222222",
      }),
    ),
  ).rejects.toThrow("current way map");
  await expect(readFile(join(graph, ".traffic-request.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("bounds missing results and unserved successes, but waits through an admitted rebuild", async () => {
  const owner = context();
  const request = join(graph, ".traffic-request.json");
  const waiting = withDataExecutionScope(owner, () =>
    requestTrafficMaintenance({ plan: "rebuild-extract" }),
  );
  await vi.waitFor(() => readFile(request, "utf8"));
  const original = JSON.parse(await readFile(request, "utf8"));
  const fence = join(graph, ".traffic-maintenance.json");
  await writeFile(fence, "{}");
  // The pending request polls this file, so replace it whole as the service does.
  await atomic.atomicWriteFile(request, JSON.stringify({ ...original, deadlineAt: 1 }), {
    durability: "visibility",
  });
  expect(await trafficRequestState(owner)).toBe("pending");
  await writeFile(join(graph, ".traffic-result.json"), "{");
  await rm(fence);
  await expect(waiting).rejects.toThrow("did not succeed");
  expect(JSON.parse(await readFile(request, "utf8")).withdrawn).toBe(true);
  expect(await trafficRequestState(owner)).toBe("failed");
  vi.stubEnv("TRAFFIC_VALHALLA_URL", "http://127.0.0.1:1");
  await writeFile(
    join(graph, ".traffic-result.json"),
    JSON.stringify({ operationId: original.operationId, ok: true, graphGeneration: generation }),
  );
  expect(await trafficRequestState(owner)).toBe("failed");
  await rm(join(graph, ".traffic-result.json"));
  await rm(join(graph, "traffic-engine.json"));
  await expect(
    withDataExecutionScope(context("d".repeat(64)), () =>
      requestTrafficMaintenance({ plan: "rebuild-extract" }),
    ),
  ).resolves.toEqual({ changed: false });
}, 13000);

it.each(["fence", "way map backup", "result"])(
  "rechecks a racing %s after durably withdrawing an expired request",
  async (evidence) => {
    const owner = context();
    const request = join(graph, ".traffic-request.json");
    const plan = "rebuild-extract";
    const original = {
      operationId: createHash("sha256")
        .update(owner.execution.fingerprint + plan)
        .digest("hex"),
      plan,
      expectedGeneration: null,
      deadlineAt: 1,
    };
    await writeFile(request, JSON.stringify(original));
    await writeFile(join(graph, ".traffic-result.json"), "{");
    const fence = join(graph, ".traffic-maintenance.json");
    const write = atomic.atomicWriteFile;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    vi.spyOn(atomic, "atomicWriteFile").mockImplementationOnce(async (path, data, options) => {
      expect(options.durability).toBe("full");
      if (evidence === "fence") await writeFile(fence, JSON.stringify(original));
      else if (evidence === "way map backup")
        await writeFile(join(graph, ".traffic-way-edges.previous"), "");
      else {
        await writeFile(
          join(graph, "traffic-generations.json"),
          JSON.stringify({
            schemaVersion: 1,
            graphGeneration: generation,
            extractGeneration: generation,
            waysToEdgesGeneration: generation,
            completedAt: new Date().toISOString(),
          }),
        );
        await writeFile(
          join(graph, ".traffic-result.json"),
          JSON.stringify({
            operationId: original.operationId,
            ok: true,
            graphGeneration: generation,
          }),
        );
      }
      await write(path, data, options);
    });
    const expected = evidence === "result" ? "succeeded" : "pending";
    expect(await trafficRequestState(owner)).toBe(expected);
    expect(JSON.parse(await readFile(request, "utf8")).withdrawn).toBe(true);
    expect(await trafficRequestState(context())).toBe(expected);
    if (evidence === "fence") {
      await rm(request);
      expect(await trafficRequestState(context())).toBe("pending");
    }
    if (evidence === "way map backup") {
      await rm(join(graph, ".traffic-way-edges.previous"));
      expect(await trafficRequestState(context())).toBe("failed");
    }
  },
);
