/** Independent process: a wedged or dead poller cannot prevent traffic expiry. */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createMaintenancePauseReporter,
  recoverTrafficWriterLock,
} from "./jobs/traffic/supervision.js";
import { expireLiveTraffic } from "./jobs/traffic/write-live.js";
import { atomicWriteFile } from "./utils/atomic-write.js";
import { entryExecArgv } from "./utils/entry-module.js";

const dataDir = process.env.DATA_DIR ?? "/data";
const statePath = join(dataDir, "traffic", "live-state.json");
const tarPath =
  process.env.TRAFFIC_TAR_PATH?.trim() || join(dataDir, "valhalla", "osm-pbf", "traffic.tar");
const maintenanceFence = join(dirname(tarPath), ".traffic-maintenance.json");
const maintenancePause = createMaintenancePauseReporter({
  report: (message) => console.error(message),
});
let worker: ChildProcess | undefined;
let stopping = false;
let fenced = false;
/** Kills the worker and the tools it started. They share its process group; one
 * that outlived a killed worker would go on writing files of a job that ended. */
const killWorkerGroup = (child: ChildProcess) => {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    // Nothing of the group is left.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
};
const stopWorker = async () => {
  const child = worker;
  if (!child) return;
  const exited =
    child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  killWorkerGroup(child);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Traffic worker did not exit after SIGKILL")),
          5000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (worker === child) worker = undefined;
};
const disableServing = () =>
  atomicWriteFile(
    join(dirname(tarPath), ".traffic-disable.json"),
    JSON.stringify({ requestedAt: new Date().toISOString() }),
    { durability: "full" },
  );
const shutdown = async () => {
  stopping = true;
  try {
    await stopWorker();
    if (existsSync(tarPath) && !existsSync(maintenanceFence)) {
      await recoverTrafficWriterLock({ statePath, now: Number.MAX_SAFE_INTEGER, stopWorker });
      await expireLiveTraffic({ tarPath, statePath, now: Number.MAX_SAFE_INTEGER });
    }
  } catch {
    if (!existsSync(maintenanceFence))
      await disableServing().catch(() => console.error("Traffic shutdown fence failed"));
  }
};
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});

while (!stopping) {
  try {
    if (existsSync(maintenanceFence)) {
      maintenancePause.paused(() => {
        try {
          return readFileSync(maintenanceFence, "utf8").slice(0, 4096);
        } catch {
          return null; // Gone again, or unreadable: reported as an unknown job.
        }
      });
    } else {
      maintenancePause.resumed();
    }
    await recoverTrafficWriterLock({ statePath, workerPid: worker?.pid, stopWorker });
    if (!existsSync(maintenanceFence) && existsSync(tarPath))
      await expireLiveTraffic({ tarPath, statePath });
    // The waiter and recovery run in this worker. Live writes check the
    // fence under their lock, so keep the worker available during a rebuild.
    if (!worker && !fenced) {
      const entry = new URL("./index.ts", import.meta.url);
      worker = spawn(process.execPath, [...entryExecArgv(entry), fileURLToPath(entry)], {
        stdio: "inherit",
        env: process.env,
        detached: true,
      });
      const child = worker;
      child.once("exit", () => {
        killWorkerGroup(child);
        if (worker === child) worker = undefined;
      });
      child.once("error", () => {
        if (worker === child) worker = undefined;
      });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST" && !existsSync(maintenanceFence)) {
      fenced = true;
      await stopWorker().catch(() => undefined);
      try {
        await disableServing();
      } catch {
        console.error(
          "Traffic safety fence failed; Valhalla serving requires operator intervention",
        );
      }
      console.error(
        "Traffic supervisor fenced the worker; repair journal/graph and restart explicitly",
      );
    }
  }
  if (!stopping) await new Promise((resolve) => setTimeout(resolve, 5000));
}

await shutdown();
