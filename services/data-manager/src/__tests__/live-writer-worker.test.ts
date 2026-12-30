import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { spanKey } from "../jobs/traffic/conditions-to-edges.js";
import { createLiveTrafficWriter } from "../jobs/traffic/live-writer-client.js";
import type {
  LiveWriterRequest,
  LiveWriterResponse,
} from "../jobs/traffic/live-writer-protocol.js";
import { recoverTrafficWriterLock } from "../jobs/traffic/supervision.js";
import { entryExecArgv } from "../utils/entry-module.js";
import { trafficFixture } from "./live-writer-fixture.js";

it("keeps the parent responsive while a worker is stalled and awaits termination on close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-writer-stall-"));
  const marker = join(dir, "started");
  const entry = join(dir, "stall.mjs");
  writeFileSync(
    entry,
    `import { parentPort } from 'node:worker_threads'; import { writeFileSync } from 'node:fs';
    parentPort.on('message', () => { writeFileSync(${JSON.stringify(marker)}, 'started'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });`,
  );
  const writer = createLiveTrafficWriter({
    workerUrl: pathToFileURL(entry),
    shutdownTimeoutMs: 20,
  });
  const result = writer
    .write({
      tarPath: join(dir, "tar"),
      statePath: join(dir, "state"),
      csv: "",
      waysToEdges: new Map(),
    })
    .catch((error) => error);
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(5);
    expect(existsSync(marker)).toBe(true);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    await delay(20);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
    await writer.close();
    expect(await result).toBeInstanceOf(Error);
  } finally {
    await writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("shares the parent lock PID and cannot continue writing after that parent dies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-writer-parent-"));
  const tarPath = join(dir, "traffic.tar");
  const statePath = join(dir, "state.json");
  writeFileSync(tarPath, trafficFixture(1000, 1000));
  const clientUrl = new URL("../jobs/traffic/live-writer-client.ts", import.meta.url).href;
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
  const child = spawn(
    process.execPath,
    [
      "--import",
      loader,
      "--input-type=module",
      "--eval",
      `import { createLiveTrafficWriter } from ${JSON.stringify(clientUrl)};
    const writer = createLiveTrafficWriter();
    await writer.write({ tarPath: ${JSON.stringify(tarPath)}, statePath: ${JSON.stringify(statePath)}, csv: '', waysToEdges: new Map() });
    await new Promise(() => {});`,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = once(child, "exit");
  try {
    const ownerPath = join(`${statePath}.lock`, "owner.json");
    let owner: { pid: number } | undefined;
    const deadline = Date.now() + 10000;
    while (!owner && Date.now() < deadline) {
      try {
        owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      } catch {
        await delay(2);
      }
    }
    expect(owner, stderr).toEqual(expect.objectContaining({ pid: child.pid }));
    child.kill("SIGKILL");
    await exited;
    const afterExit = readFileSync(tarPath);
    await delay(30);
    expect(readFileSync(tarPath).equals(afterExit)).toBe(true);
    await recoverTrafficWriterLock({
      statePath,
      workerPid: child.pid,
      now: Number.MAX_SAFE_INTEGER,
      stopWorker: async () => {
        await exited;
      },
    });
    expect(existsSync(`${statePath}.lock`)).toBe(false);
  } finally {
    child.kill("SIGKILL");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

it.skipIf(process.env.OPENMAPX_RUN_BUILT_WORKER_TESTS !== "1")(
  "starts the service and its workers from the bundled outputs",
  () => {
    const dist = (name: string) =>
      readFileSync(new URL(`../../dist/${name}`, import.meta.url), "utf8");
    expect(dist("supervisor.mjs")).toContain('new URL("./index.mjs", import.meta.url)');
    // The fetch globals are replaced before any module of the service runs.
    expect(dist("index.mjs")).toMatch(
      /import "\.\/undici-fetch\.mjs";\nimport "\.\/service\.mjs";/,
    );
    expect(dist("undici-fetch.mjs")).toContain("globalThis.fetch = ");
    for (const worker of ["live-writer-worker", "extractor-worker"]) {
      expect(dist("service.mjs")).toContain(`new URL("./${worker}.mjs", import.meta.url)`);
    }
  },
);

it.skipIf(process.env.OPENMAPX_RUN_BUILT_WORKER_TESTS !== "1")(
  "runs the bundled traffic writer worker with plain Node against a real tar",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "openmapx-writer-built-"));
    const tarPath = join(dir, "traffic.tar");
    writeFileSync(tarPath, trafficFixture());
    const writer = createLiveTrafficWriter({
      workerUrl: new URL("../../dist/live-writer-worker.mjs", import.meta.url),
    });
    try {
      const measured = { forward: true, level: 2, tile: 0, index: 1 };
      const key = spanKey("speed", {
        wayId: 1,
        dir: "f",
        startFraction: 0.25,
        endFraction: 0.75,
        geometry: [
          [5.1225, 52.12],
          [5.1275, 52.12],
        ],
      });
      const result = await writer.write({
        tarPath,
        statePath: join(dir, "state.json"),
        csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape,speed_sites\n1,f,30,50,queuing,0.25,0.75,5.1225 52.12;5.1275 52.12,feed-a:1767225600000:1;2\n",
        waysToEdges: new Map([[1, [measured, { ...measured, index: 2 }]]]),
        speedEdges: new Map([[key, [{ ...measured, portion: { from: 0.1, to: 0.9 } }]]]),
      });
      expect(result.speedCoverage?.bySource).toEqual([
        {
          source: "feed-a",
          received: 2,
          matched: 2,
          unmatched: {},
          resolved: 2,
          applied: 2,
          appliedEdges: 1,
        },
      ]);
      expect(result.written).toBe(1);
      const record = readFileSync(tarPath).readBigUInt64LE(1536 + 32 + 8);
      expect(record & 0x7fn).toBe(15n);
      // The directed edge has different bounds from the OSM way in the CSV.
      expect((record >> 28n) & 255n).toBe(26n);
      expect((record >> 36n) & 255n).toBe(229n);
    } finally {
      await writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  10000,
);

it("fails closed when a direct reuseGraphDataKey request does not match worker cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-writer-mismatch-"));
  const tarPath = join(dir, "traffic.tar");
  const statePath = join(dir, "state.json");
  writeFileSync(tarPath, trafficFixture());
  const entry = new URL("../jobs/traffic/live-writer-worker.ts", import.meta.url);
  const worker = new Worker(entry, { execArgv: entryExecArgv(entry) });
  const call = (request: LiveWriterRequest): Promise<LiveWriterResponse> =>
    new Promise((resolve, reject) => {
      const onMsg = (msg: LiveWriterResponse) => {
        if (msg.id !== request.id || msg.type === "warning") return;
        worker.off("message", onMsg);
        worker.off("error", onErr);
        resolve(msg);
      };
      const onErr = (err: Error) => {
        worker.off("message", onMsg);
        reject(err);
      };
      worker.on("message", onMsg);
      worker.on("error", onErr);
      worker.postMessage(request);
    });
  try {
    const baseDeps = {
      tarPath,
      statePath,
      csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n1,f,30,50,queuing,0,1,\n",
    };
    const ways = new Map([[1, [{ forward: true, level: 2, tile: 0, index: 1 }]]]);

    // Cold worker rejects reuseGraphDataKey
    const cold = await call({ id: 1, deps: baseDeps, reuseGraphDataKey: "k1" });
    expect(cold.type).toBe("error");
    if (cold.type === "error") expect(cold.error.message).toMatch(/graph cache mismatch/i);

    // Populate worker cache with k1
    const seeded = await call({
      id: 2,
      deps: { ...baseDeps, waysToEdges: ways },
      cacheGraphDataKey: "k1",
    });
    expect(seeded.type).toBe("result");

    // Wrong key fails closed without mutating cached k1
    const wrong = await call({ id: 3, deps: baseDeps, reuseGraphDataKey: "k2" });
    expect(wrong.type).toBe("error");
    if (wrong.type === "error") expect(wrong.error.message).toMatch(/graph cache mismatch/i);

    // Matching key k1 still works
    const reused = await call({ id: 4, deps: baseDeps, reuseGraphDataKey: "k1" });
    expect(reused.type).toBe("result");
    if (reused.type === "result") expect(reused.result.written).toBe(1);

    // Unkeyed write clears worker cache
    const unkeyed = await call({ id: 5, deps: { ...baseDeps, waysToEdges: ways } });
    expect(unkeyed.type).toBe("result");

    // Reusing k1 after unkeyed write fails closed
    const afterClear = await call({ id: 6, deps: baseDeps, reuseGraphDataKey: "k1" });
    expect(afterClear.type).toBe("error");
    if (afterClear.type === "error")
      expect(afterClear.error.message).toMatch(/graph cache mismatch/i);
  } finally {
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
