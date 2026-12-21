import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "..", "scripts", "openmapx-serve.sh");

/**
 * Stands in for the MOTIS binary: records every import and server it runs
 * with the directory it runs in, fails an import in a directory marked
 * corrupt, and serves until it is told to stop.
 */
const FAKE_MOTIS = `#!/bin/sh
slot=$(basename "$(pwd -P)")
echo "$1-start $slot" >>"$FAKE_LOG"
if [ "$1" = import ]; then
  if [ -f corrupt ]; then echo "import-fail $slot" >>"$FAKE_LOG"; exit 3; fi
  exit 0
fi
trap 'sleep "\${FAKE_STOP_DELAY:-0}"; echo "server-exit $slot" >>"$FAKE_LOG"; exit 0' TERM
while :; do sleep 0.05; done
`;

let root: string, data: string, log: string, wrapper: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-motis-serve-"));
  data = join(root, "motis-data");
  log = join(root, "events.log");
  for (const slot of ["A", "B"]) {
    mkdirSync(join(data, "slots", slot), { recursive: true });
    writeFileSync(join(data, "slots", slot, "config.yml"), "server: {}\n");
  }
  writeFileSync(join(root, "motis"), FAKE_MOTIS, { mode: 0o700 });
  writeFileSync(log, "");
});
afterEach(async () => {
  await stop();
  rmSync(root, { recursive: true, force: true });
});

function point(alias: "live" | "staging", slot: string) {
  const temporary = join(data, `${alias}.tmp`);
  rmSync(temporary, { force: true });
  symlinkSync(join("slots", slot), temporary);
  renameSync(temporary, join(data, alias));
}
function request(alias: "live" | "staging", text: string) {
  const path = join(data, `restart-${alias}.request`);
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}
function run(alias: "live" | "staging" | "other" = "live", env: Record<string, string> = {}) {
  wrapper = spawn("/bin/sh", [script, alias], {
    env: {
      PATH: process.env.PATH ?? "",
      OPENMAPX_MOTIS_ROOT: data,
      OPENMAPX_MOTIS_BIN: join(root, "motis"),
      OPENMAPX_MOTIS_POLL_SECONDS: "0.05",
      FAKE_LOG: log,
      ...env,
    },
    stdio: "ignore",
  });
  return wrapper;
}
async function stop() {
  const child = wrapper;
  wrapper = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}
const events = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
function state(alias = "live"): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(data, `serving-${alias}.json`), "utf8"));
  } catch {
    return undefined;
  }
}
/** The most servers that ran at the same time, from the order of their starts and exits. */
function mostServersAtOnce(): number {
  let running = 0,
    most = 0;
  for (const event of events()) {
    if (event.startsWith("server-start")) most = Math.max(most, ++running);
    if (event.startsWith("server-exit")) running--;
  }
  return most;
}
/** The state file is written before its process starts, so the log follows it. */
const logged = (expected: string[]) =>
  expect.poll(events, { timeout: 10_000, interval: 20 }).toEqual(expected);
const serving = (slot: string, id = "") =>
  expect
    .poll(() => state(), { timeout: 10_000, interval: 20 })
    .toMatchObject({ version: 1, role: "live", slot, request: id, phase: "serving" });

describe("the MOTIS serve wrapper", () => {
  it("reports idle staging healthy only after the wrapper releases its assignment", async () => {
    const health = () =>
      spawnSync("/bin/sh", [script, "health-staging"], {
        env: { PATH: process.env.PATH, OPENMAPX_MOTIS_ROOT: data },
      }).status;
    run("staging");
    await expect.poll(() => state("staging")?.phase).toBe("waiting");
    expect(health()).toBe(0);
    point("staging", "invalid");
    expect(health()).not.toBe(0);
    writeFileSync(join(data, "slots/B/corrupt"), "");
    point("staging", "B");
    await expect.poll(() => state("staging")?.phase).toBe("failed");
    expect(health()).not.toBe(0);
    rmSync(join(data, "staging"));
    await expect.poll(() => state("staging")?.phase).toBe("waiting");
    expect(health()).toBe(0);
  });

  it("imports and serves the directory its alias names, and stops its server when stopped", async () => {
    point("live", "A");
    const child = run();
    await serving("A");
    await logged(["import-start A", "server-start A"]);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await stop();
    expect(await exited).toBe(0);
    expect(events()).toEqual(["import-start A", "server-start A", "server-exit A"]);
  });

  it("waits for a configuration, then serves a plain directory alias as well", async () => {
    mkdirSync(join(data, "live"));
    run();
    await expect.poll(() => state()?.phase, { timeout: 10_000 }).toBe("waiting");
    expect(events()).toEqual([]);
    writeFileSync(join(data, "live", "config.yml"), "server: {}\n");
    await serving("live");
  });

  it("follows the alias with one restart, naming the request written beside the flip", async () => {
    point("live", "A");
    run();
    await serving("A");
    request("live", "run-0002");
    point("live", "B");
    await serving("B", "run-0002");
    await logged([
      "import-start A",
      "server-start A",
      "server-exit A",
      "import-start B",
      "server-start B",
    ]);
  });

  it("never names the new slot while the previous server still runs, however slowly it stops", async () => {
    point("live", "A");
    run("live", { FAKE_STOP_DELAY: "0.6" });
    await serving("A");
    point("live", "B");
    const seen: string[] = [];
    await expect
      .poll(
        () => {
          const now = `${state()?.slot}:${events().includes("server-exit A")}`;
          if (seen.at(-1) !== now) seen.push(now);
          return state()?.phase === "serving" && state()?.slot === "B";
        },
        { timeout: 10_000, interval: 10 },
      )
      .toBe(true);
    // The file named A until A's server had exited.
    expect(seen).not.toContain("B:false");
    expect(mostServersAtOnce()).toBe(1);
  });

  it("restarts on a new request alone, as a rebuilt staging slot needs", async () => {
    point("staging", "B");
    run("staging");
    await expect.poll(() => state("staging")?.phase, { timeout: 10_000 }).toBe("serving");
    request("staging", "validation_7");
    await expect
      .poll(() => state("staging"), { timeout: 10_000 })
      .toMatchObject({ role: "staging", slot: "B", request: "validation_7", phase: "serving" });
    await expect
      .poll(() => events().filter((event) => event === "server-start B"), { timeout: 10_000 })
      .toHaveLength(2);
    expect(events().filter((event) => event === "import-start B")).toHaveLength(2);
    expect(mostServersAtOnce()).toBe(1);
  });

  it("holds on a dataset that fails to import, and serves the previous slot again after the alias flips back", async () => {
    point("live", "A");
    run();
    await serving("A");
    writeFileSync(join(data, "slots", "B", "corrupt"), "");
    request("live", "promote-1");
    point("live", "B");
    await expect
      .poll(() => state(), { timeout: 10_000 })
      .toMatchObject({ slot: "B", request: "promote-1", phase: "failed" });
    expect(events().filter((event) => event.startsWith("server-start"))).toEqual([
      "server-start A",
    ]);
    request("live", "rollback-1");
    point("live", "A");
    await serving("A", "rollback-1");
    await logged([
      "import-start A",
      "server-start A",
      "server-exit A",
      "import-start B",
      "import-fail B",
      "import-start A",
      "server-start A",
    ]);
  });

  it.each([
    "../../etc/passwd",
    "x; touch pwned",
    "$(touch pwned)",
    "a".repeat(65),
    "two words",
    "",
  ])("ignores a request that is not one id: %j", async (text) => {
    point("live", "A");
    run();
    await serving("A");
    await logged(["import-start A", "server-start A"]);
    request("live", `${text}\n`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(state()).toMatchObject({ slot: "A", request: "", phase: "serving" });
    expect(events()).toEqual(["import-start A", "server-start A"]);
  });

  it("serves nothing for an alias that leaves the mounted directory", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "config.yml"), "server: {}\n");
    symlinkSync(outside, join(data, "live"));
    run();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(state()).toMatchObject({ slot: "", phase: "waiting" });
    expect(events()).toEqual([]);
  });

  it("accepts only the two aliases as its role", async () => {
    const child = run("other");
    expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(64);
    expect(events()).toEqual([]);
  });
});
