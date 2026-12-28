import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DATA_ADVISORY_LOCKS } from "@openmapx/core/data-manager-sdk";
import type { connectDatabase } from "../../db/index.js";
import { endSessions } from "./worker-scope.js";

const [NAMESPACE, KEY] = DATA_ADVISORY_LOCKS.dataManagerProcess;
/** How often a process asks for a lock it lost while PostgreSQL does not answer. */
const REGAIN_MS = 1000;

interface ProcessLock {
  /** Takes the lock, or throws while another process holds it or PostgreSQL does not answer. */
  acquire(): Promise<void>;
  close(): Promise<void>;
}

/**
 * The lock of the one data-manager process that runs and settles the data jobs
 * of a database. A connection of its own holds it for as long as the process
 * lives, so whoever gets it knows that the workers of every earlier process
 * are gone.
 *
 * PostgreSQL drops the lock with the connection, for example when it restarts.
 * The process then takes it again at once. If another process was faster, `lost`
 * has to end this process. The other one gives it time for that before it settles
 * its jobs.
 */
export function createProcessLock(connect: typeof connectDatabase, lost: () => void): ProcessLock {
  const name = `openmapx-data-manager-${randomUUID()}`,
    closing = new AbortController();
  let held = false,
    disconnects = 0;
  const sql = connect(name, {
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    // Seconds. The default waits up to 20 after a longer outage of PostgreSQL.
    backoff: REGAIN_MS / 1000,
    onclose() {
      disconnects++;
      if (!held) return;
      held = false;
      void regain();
    },
  });
  async function take(): Promise<boolean> {
    const before = disconnects;
    // PostgreSQL may not have noticed yet that this process lost its last connection.
    await endSessions(sql, name);
    // The keepalives let PostgreSQL drop the lock about a minute after the host
    // of this process vanished, instead of after two hours.
    const [row] = await sql<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${NAMESPACE},${KEY}) AS locked,
        set_config('tcp_keepalives_idle','30',false),
        set_config('tcp_keepalives_interval','10',false),
        set_config('tcp_keepalives_count','3',false)`;
    if (disconnects !== before) throw Error("The database connection was lost");
    held = row?.locked === true;
    return held;
  }
  async function regain(): Promise<void> {
    while (!closing.signal.aborted)
      try {
        if (!(await take()) && !closing.signal.aborted) lost();
        return;
      } catch {
        await delay(REGAIN_MS, undefined, { signal: closing.signal }).catch(() => {});
      }
  }
  return {
    async acquire() {
      if (!held && !(await take()))
        throw Error(
          "Another Data Manager uses this database. This one neither runs nor settles data jobs until the other has stopped",
        );
    },
    async close() {
      closing.abort();
      held = false;
      await sql.end({ timeout: 5 });
    },
  };
}
