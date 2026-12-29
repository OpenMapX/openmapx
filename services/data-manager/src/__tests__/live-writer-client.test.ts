import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { createLiveTrafficWriter } from "../jobs/traffic/live-writer-client.js";
import type { ShortcutEdges } from "../jobs/traffic/shortcut-edges.js";
import type { WayEdge } from "../jobs/traffic/ways-to-edges.js";
import { trafficFixture } from "./live-writer-fixture.js";

const dirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("rejects concurrent writes and drains an outstanding write before close", async () => {
  const temp = makeTempDir("openmapx-writer-client-");
  const writer = createLiveTrafficWriter();
  const request = {
    tarPath: join(temp, "missing.tar"),
    statePath: join(temp, "state.json"),
    csv: "",
    waysToEdges: new Map(),
  };
  const pending = writer.write(request);
  const rejected = expect(pending).rejects.toMatchObject({ code: "ENOENT" });
  await expect(writer.write(request)).rejects.toThrow(/busy/);
  await Promise.all([writer.close(), rejected]);
  await expect(writer.write(request)).rejects.toThrow(/closed/);
});
it("rejects pending and future writes when the worker exits without releasing owner state", async () => {
  const dir = makeTempDir("openmapx-writer-exit-");
  const entry = join(dir, "exit.mjs");
  writeFileSync(
    entry,
    'import { parentPort } from "node:worker_threads"; parentPort.on("message", () => process.exit(7));',
  );
  const onFailure = vi.fn();
  const writer = createLiveTrafficWriter({ workerUrl: pathToFileURL(entry), onFailure });
  const request = {
    tarPath: join(dir, "missing"),
    statePath: join(dir, "state"),
    csv: "",
    waysToEdges: new Map(),
  };
  try {
    await expect(writer.write(request)).rejects.toThrow(/exited/);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Live traffic writer exited (7)" }),
    );
    await expect(writer.write(request)).rejects.toThrow(/exited/);
  } finally {
    await writer.close();
  }
});

it("reuses cached graph data across worker messages only when key and object references match", async () => {
  const dir = makeTempDir("openmapx-writer-wire-");
  const logPath = join(dir, "messages.jsonl");
  const entry = join(dir, "spy-worker.mjs");
  writeFileSync(
    entry,
    `import { parentPort } from "node:worker_threads";
     import { appendFileSync } from "node:fs";
     let call = 0;
     parentPort.on("message", (msg) => {
       call++;
       appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
         call,
         cacheGraphDataKey: msg.cacheGraphDataKey ?? null,
         reuseGraphDataKey: msg.reuseGraphDataKey ?? null,
         hasWays: "waysToEdges" in msg.deps,
         hasShortcuts: "shortcuts" in msg.deps,
         wayCount: msg.deps.waysToEdges ? msg.deps.waysToEdges.size : null,
       }) + "\\n");
       if (msg.deps.csv === "FAIL") {
         parentPort.postMessage({ id: msg.id, type: "error", error: { name: "Error", message: "boom" } });
         return;
       }
       parentPort.postMessage({
         id: msg.id,
         type: "result",
         result: {
           written: 0, matched: 0, total: 0, outOfBounds: 0,
           closedEdges: 0, cappedEdges: 0, overridesUnresolved: 0, appliedObservationIds: [],
         },
       });
     });`,
  );
  const writer = createLiveTrafficWriter({ workerUrl: pathToFileURL(entry) });
  const waysA = new Map<number, WayEdge[]>([[1, [{ forward: true, level: 2, tile: 0, index: 1 }]]]);
  const waysB = new Map<number, WayEdge[]>([[2, [{ forward: true, level: 2, tile: 0, index: 2 }]]]);
  const shortcutsA: ShortcutEdges[] = [];
  const shortcutsB: ShortcutEdges[] = [];
  const base = { tarPath: join(dir, "t.tar"), statePath: join(dir, "s.json"), csv: "" };
  try {
    // 1. First keyed write sends full maps with cacheGraphDataKey
    await writer.write({ ...base, waysToEdges: waysA, shortcuts: shortcutsA, graphDataKey: "k1" });
    // 2. Identical key + refs reuses worker copy without sending waysToEdges/shortcuts
    await writer.write({ ...base, waysToEdges: waysA, shortcuts: shortcutsA, graphDataKey: "k1" });
    // 3. Different key re-sends full maps
    await writer.write({ ...base, waysToEdges: waysA, shortcuts: shortcutsA, graphDataKey: "k2" });
    // 4. Same key but different waysToEdges reference re-sends full maps
    await writer.write({ ...base, waysToEdges: waysB, shortcuts: shortcutsA, graphDataKey: "k2" });
    // 5. Same key + waysToEdges but different shortcuts reference re-sends full maps
    await writer.write({ ...base, waysToEdges: waysB, shortcuts: shortcutsB, graphDataKey: "k2" });
    // 6. Unkeyed write sends full maps without caching and clears prior client cache
    await writer.write({ ...base, waysToEdges: waysB, shortcuts: shortcutsB });
    // 7. Re-using k2 after unkeyed write must send cacheGraphDataKey again
    await writer.write({ ...base, waysToEdges: waysB, shortcuts: shortcutsB, graphDataKey: "k2" });
    // 8. Worker error response clears client cache
    await expect(
      writer.write({
        ...base,
        csv: "FAIL",
        waysToEdges: waysB,
        shortcuts: shortcutsB,
        graphDataKey: "k2",
      }),
    ).rejects.toThrow("boom");
    // 9. After error, same key must re-send full maps cleanly
    await writer.write({ ...base, waysToEdges: waysB, shortcuts: shortcutsB, graphDataKey: "k2" });
  } finally {
    await writer.close();
  }

  const calls = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(calls).toEqual([
    {
      call: 1,
      cacheGraphDataKey: "k1",
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
    {
      call: 2,
      cacheGraphDataKey: null,
      reuseGraphDataKey: "k1",
      hasWays: false,
      hasShortcuts: false,
      wayCount: null,
    },
    {
      call: 3,
      cacheGraphDataKey: "k2",
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
    {
      call: 4,
      cacheGraphDataKey: "k2",
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
    {
      call: 5,
      cacheGraphDataKey: "k2",
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
    {
      call: 6,
      cacheGraphDataKey: null,
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
    {
      call: 7,
      cacheGraphDataKey: "k2",
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
    {
      call: 8,
      cacheGraphDataKey: null,
      reuseGraphDataKey: "k2",
      hasWays: false,
      hasShortcuts: false,
      wayCount: null,
    },
    {
      call: 9,
      cacheGraphDataKey: "k2",
      reuseGraphDataKey: null,
      hasWays: true,
      hasShortcuts: true,
      wayCount: 1,
    },
  ]);
});

it("produces identical traffic.tar bytes on repeated keyed writes and updates cleanly on key or unkeyed map changes", async () => {
  const dir = makeTempDir("openmapx-writer-reuse-real-");
  const tarCached = join(dir, "cached.tar");
  const tarFresh = join(dir, "fresh.tar");
  const fixture = trafficFixture(1, 6);
  writeFileSync(tarCached, fixture);
  writeFileSync(tarFresh, fixture);

  const ways = new Map<number, WayEdge[]>([
    [1, [{ forward: true, level: 2, tile: 0, index: 1 }]],
    [2, [{ forward: true, level: 2, tile: 0, index: 2 }]],
  ]);
  const shortcuts: ShortcutEdges[] = [
    {
      level: 2,
      tile: 0,
      index: 4,
      parts: [{ level: 2, tile: 0, index: 1, length: 500, speed: 50 }],
    },
  ];
  const csv1 =
    "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n1,f,30,50,queuing,0,1,\n";
  const csv2 =
    "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n1,f,20,50,congested,0,1,\n2,f,40,50,free,0,1,\n";

  const cachedWriter = createLiveTrafficWriter();
  const freshWriter = createLiveTrafficWriter();
  try {
    const r1Cached = await cachedWriter.write({
      tarPath: tarCached,
      statePath: join(dir, "cached-state.json"),
      csv: csv1,
      waysToEdges: ways,
      shortcuts,
      graphDataKey: "graph-v1",
    });
    const r1Fresh = await freshWriter.write({
      tarPath: tarFresh,
      statePath: join(dir, "fresh-state.json"),
      csv: csv1,
      waysToEdges: ways,
      shortcuts,
    });
    expect(r1Cached).toEqual(r1Fresh);

    // Cycle 2 reuses the worker's cached waysToEdges + shortcuts
    const r2Cached = await cachedWriter.write({
      tarPath: tarCached,
      statePath: join(dir, "cached-state.json"),
      csv: csv2,
      waysToEdges: ways,
      shortcuts,
      graphDataKey: "graph-v1",
    });
    const r2Fresh = await freshWriter.write({
      tarPath: tarFresh,
      statePath: join(dir, "fresh-state.json"),
      csv: csv2,
      waysToEdges: ways,
      shortcuts,
    });
    expect(r2Cached).toEqual(r2Fresh);
    expect(r2Cached.written).toBe(2);
    expect(r2Cached.shortcutEdges).toBe(1);

    // Compare speed records (skip tile header last_update at offset 1536+8..1536+16)
    const cachedBytes = readFileSync(tarCached);
    const freshBytes = readFileSync(tarFresh);
    expect(cachedBytes.subarray(1536 + 32)).toEqual(freshBytes.subarray(1536 + 32));

    // Cycle 3: omit graphDataKey and mutate the Map in place: must NOT serve stale data
    ways.set(1, [{ forward: true, level: 2, tile: 0, index: 3 }]);
    const r3 = await cachedWriter.write({
      tarPath: tarCached,
      statePath: join(dir, "cached-state.json"),
      csv: csv1,
      waysToEdges: ways,
      shortcuts: [],
    });
    expect(r3.written).toBe(1);
    const afterMutation = readFileSync(tarCached);
    // Edge 1 was cleared (unknown raw sentinel 127), edge 3 now holds 30 kph (raw bucket 15)
    expect(Number(afterMutation.readBigUInt64LE(1536 + 32 + 1 * 8) & 0x7fn)).toBe(127);
    expect(Number(afterMutation.readBigUInt64LE(1536 + 32 + 3 * 8) & 0x7fn)).toBe(15);

    // Cycle 4: new graphDataKey updates the cached graph cleanly
    const waysV2 = new Map<number, WayEdge[]>([
      [1, [{ forward: true, level: 2, tile: 0, index: 5 }]],
    ]);
    const r4 = await cachedWriter.write({
      tarPath: tarCached,
      statePath: join(dir, "cached-state.json"),
      csv: csv1,
      waysToEdges: waysV2,
      shortcuts: [],
      graphDataKey: "graph-v2",
    });
    expect(r4.written).toBe(1);
    const afterV2 = readFileSync(tarCached);
    expect(Number(afterV2.readBigUInt64LE(1536 + 32 + 3 * 8) & 0x7fn)).toBe(127);
    expect(Number(afterV2.readBigUInt64LE(1536 + 32 + 5 * 8) & 0x7fn)).toBe(15);
  } finally {
    await Promise.all([cachedWriter.close(), freshWriter.close()]);
  }
});
