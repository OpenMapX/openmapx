import { afterEach, expect, it, vi } from "vitest";
import { createServingCoverageReader } from "../osm-query-engine-state";

const area = {
  outer: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ],
  ],
  exclusions: [],
} as const;
const a = {
  serviceId: "valhalla" as const,
  artifactDigest: "a".repeat(64),
  boundaryDigest: "b".repeat(64),
  polygons: [area],
};
const b = { ...a, artifactDigest: "d".repeat(64) };
const endpoint = "http://openmapx-valhalla:8002";
const boot = "10101010-1010-4010-8010-101010101010";
const signal = AbortSignal.timeout(10_000);
const response = (record: typeof a, generation = boot) =>
  Response.json({
    openmapx_osm: {
      state: "changed",
      coverage: {
        artifactDigest: record.artifactDigest,
        boundaryDigest: record.boundaryDigest,
        generation,
      },
    },
  });
afterEach(() => vi.useRealTimers());

it("requires both stale replicas to observe the running graph again after every wait", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const inventory = vi.fn(async () => [a]);
  const dispatch = vi.fn(async () => response(a));
  const replicas = [0, 1].map(() =>
    createServingCoverageReader(() => endpoint, inventory, dispatch),
  );
  const initial = await Promise.all(
    replicas.map((reader) => reader.observe("valhalla", endpoint, signal)),
  );
  for (const entry of initial) expect(entry.state).toBe("verified");
  let serving: typeof a | undefined = b;
  dispatch.mockImplementation(async () => {
    if (!serving) throw Error("down");
    return response(serving);
  });
  for (const [index, reader] of replicas.entries()) {
    const expected = initial[index];
    if (expected?.state !== "verified") throw Error("unverified");
    expect(await reader.confirm("valhalla", expected, signal)).toBe(false);
  }
  serving = undefined;
  for (const reader of replicas)
    expect((await reader.observe("valhalla", endpoint, signal)).state).toBe("unknown");
  serving = b;
  inventory.mockResolvedValue([b]);
  for (const reader of replicas)
    expect(await reader.observe("valhalla", endpoint, signal)).toMatchObject({
      state: "verified",
      artifactDigest: b.artifactDigest,
    });
});
it("shares only concurrent probes, isolates cancellation and rejects a replaced endpoint", async () => {
  const pending = Promise.withResolvers<Response>();
  const dispatch = vi.fn(() => pending.promise);
  let current = endpoint;
  const reader = createServingCoverageReader(
    () => current,
    async () => [a],
    dispatch,
  );
  const controller = new AbortController();
  const first = reader.observe("valhalla", endpoint, controller.signal);
  const second = reader.observe("valhalla", endpoint, signal);
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  controller.abort();
  pending.resolve(response(a));
  expect((await first).state).toBe("unknown");
  expect((await second).state).toBe("verified");
  current = "http://different";
  expect((await reader.observe("valhalla", endpoint, signal)).state).toBe("unknown");
});
