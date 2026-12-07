import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseAttemptRecord, ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AttemptLease, HelperClock } from "../src/release-helper/attempt";
import { migrateDatabase } from "../src/release-helper/migrate";
import { ProgressWriter } from "../src/release-helper/progress";
import {
  clock,
  containerIdOf,
  docker,
  type MigrationBehaviour,
  serviceContainer,
  testClock,
} from "./helpers/release-helper-docker";
import {
  candidateOf,
  commitGeneration,
  emptyInstance,
  imageIdOf,
  releaseWith,
} from "./helpers/release-helper-instance";

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn((await import("./helpers/release-helper-docker")).fakeExeca),
}));

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const roots: string[] = [];
let rootDir: string;
let infraDir: string;
let G1: string;
let update: ReleaseUpdateRecord;
const release = releaseWith();
const head = release.databaseMigrationHead;
const atHead: coreServices.DatabaseFingerprint = {
  newestMigrationAt: head.when,
  extensionMigrations: { count: 0, newestAppliedAt: null },
};
const behind: coreServices.DatabaseFingerprint = {
  ...atHead,
  newestMigrationAt: head.when - 86_400_000,
};
const apiContainer = containerIdOf("api");
const migrationLabel = "label=org.openmapx.migration=api";

beforeEach(async () => {
  docker.reset();
  clock.t = 1_800_000_000_000;
  rootDir = emptyInstance();
  roots.push(rootDir);
  infraDir = join(rootDir, "infra", "docker");
  const G0 = await commitGeneration(rootDir, release);
  G1 = await commitGeneration(rootDir, release);
  docker.containers = [serviceContainer("api", "/somewhere/docker-compose.generated.yml")];
  update = {
    version: 1,
    updateId: U,
    apiJobId: null,
    maintenanceId: null,
    from: {
      releaseId: "v1.0.0",
      manifestDigest: `sha256:${"1".repeat(64)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: imageIdOf("agent-n"),
    },
    to: candidateOf(release),
    backupId: null,
    createdAt: new Date(clock.t).toISOString(),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const attempt: ReleaseAttemptRecord = {
  version: 1,
  updateId: U,
  attemptId: A,
  mode: "apply",
  leaseId: "0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e",
  leaseChild: A,
  deadlineAt: new Date(1_800_000_000_000 + 86_400_000).toISOString(),
  launchedBy: "ops-agent",
  launcherContainerId: null,
};

async function migrate(input: {
  before: coreServices.DatabaseFingerprint;
  exit?: MigrationBehaviour["exit"];
  after?: coreServices.DatabaseFingerprint;
  afterReads?: ("fail" | coreServices.DatabaseFingerprint)[];
  forwardDeadlinePassesAfterMs?: number;
  /** The run hangs, ignoring `docker stop`, until the clock passes this many ms. */
  hangsForMs?: number;
  onStart?: () => void;
  signal?: AbortSignal;
  clock?: HelperClock;
  restoring?: () => void;
}) {
  const startedAt = clock.t;
  const lease: AttemptLease = {
    forward() {
      if (
        input.forwardDeadlinePassesAfterMs !== undefined &&
        clock.t >= startedAt + input.forwardDeadlinePassesAfterMs
      )
        throw Error("The release helper's forward deadline passed");
    },
    restoring: input.restoring ?? (() => {}),
    settle: async () => {},
  };
  const hangs = input.forwardDeadlinePassesAfterMs !== undefined || input.hangsForMs !== undefined;
  docker.database = input.before;
  docker.migration = {
    exit: hangs ? "hang" : (input.exit ?? 0),
    ignoresStop: input.hangsForMs !== undefined,
    after: input.after ?? (input.exit === 0 || input.exit === undefined ? atHead : undefined),
    onStart: input.onStart,
    onEnd: () => {
      if (input.afterReads) docker.reads.push(...input.afterReads);
    },
  };
  const stopped: string[] = [];
  const result = await migrateDatabase({
    infraDir,
    update,
    committedRevisionId: G1,
    before: input.before,
    lease,
    progress: new ProgressWriter(infraDir, attempt, testClock),
    stoppedApi: (id) => stopped.push(id),
    signal: input.signal ?? new AbortController().signal,
    clock: input.clock ?? testClock,
  });
  return { result, stopped };
}

/**
 * A clock that ends a run hanging for `ms` once that much time has passed. A
 * wait cut short by an aborted signal does not move the time; after twenty
 * of them the run ends too, so a spinning loop cannot hang the test.
 */
function clockEndingRunAfter(ms: number) {
  const startedAt = clock.t;
  let immediate = 0;
  const helperClock: HelperClock = {
    now: () => clock.t,
    sleep: async (wait, signal) => {
      if (signal?.aborted) {
        immediate += 1;
        if (immediate > 20) docker.pendingStop?.();
        return;
      }
      clock.t += wait;
      if (clock.t >= startedAt + ms) docker.pendingStop?.();
    },
  };
  return { helperClock, immediateWaits: () => immediate };
}

const migrationStops = () =>
  docker.stopCalls().filter((args) => args.includes("-t") && !args.includes(apiContainer));

function progress() {
  return JSON.parse(
    readFileSync(join(coreServices.releaseUpdateDirectory(infraDir, U), "progress.json"), "utf8"),
  );
}

it("skips the migration when the database is not behind the candidate", async () => {
  expect((await migrate({ before: atHead })).result).toBe("skipped");
  expect(docker.calls).toEqual([]);
});

it("stops the API, migrates with the candidate's image against G1 and records migrated", async () => {
  const { result, stopped } = await migrate({ before: behind, exit: 0 });
  expect(result).toBe("migrated");
  expect(stopped).toEqual([apiContainer]);
  expect(docker.stopped()).toEqual([apiContainer]);
  const run = docker.composeRuns()[0] ?? [];
  expect(run).toEqual(
    expect.arrayContaining(["run", "--rm", "-T", "--no-deps", "api", "node", "dist/migrate.js"]),
  );
  const labels = run.flatMap((arg, index) => (run[index - 1] === "--label" ? [arg] : []));
  expect(labels.sort()).toEqual(
    [`org.openmapx.migration.update=${U}`, "org.openmapx.migration=api"].sort(),
  );
  expect(docker.composeFileOf(0)).toContain(`generations/${G1}/`);
  expect(progress()).toMatchObject({ phase: "migrated", outcome: null });
});

it("stops the API before the migration runs", async () => {
  await migrate({ before: behind, exit: 0 });
  const stopAt = docker.calls.findIndex((args) => args[0] === "stop");
  const runAt = docker.calls.findIndex((args) => args.includes("run"));
  expect(stopAt).toBeGreaterThanOrEqual(0);
  expect(stopAt).toBeLessThan(runAt);
});

it("restores when the migration fails and the fingerprint is unchanged", async () => {
  expect((await migrate({ before: behind, exit: 1, after: behind })).result).toBe("restored");
  expect(
    docker.calls.some(
      (args) => args[1] === "ls" && args.includes(`label=org.openmapx.migration.update=${U}`),
    ),
  ).toBe(true);
});

it("continues when the transaction committed just before the stop", async () => {
  expect((await migrate({ before: behind, exit: 143, after: atHead })).result).toBe("migrated");
});

it("is unknown when the database is at neither head after a failed migration", async () => {
  const elsewhere = { ...behind, newestMigrationAt: head.when + 1 };
  expect((await migrate({ before: behind, exit: 1, after: elsewhere })).result).toBe("unknown");
});

it("decides by the fingerprint when the read after a failed migration succeeds on the third try", async () => {
  expect(
    (
      await migrate({
        before: behind,
        exit: 1,
        after: behind,
        afterReads: ["fail", "fail", behind],
      })
    ).result,
  ).toBe("restored");
});

it("is unknown when the fingerprint stays unreadable for five minutes after a failed migration", async () => {
  const result = await migrate({
    before: behind,
    exit: 1,
    after: behind,
    afterReads: Array.from({ length: 100 }, () => "fail" as const),
  });
  expect(result.result).toBe("unknown");
});

it("stops the migration at the forward deadline and decides by the fingerprint", async () => {
  expect(
    (await migrate({ before: behind, forwardDeadlinePassesAfterMs: 1000, after: behind })).result,
  ).toBe("restored");
  expect(docker.stopCalls()).toContainEqual(["stop", "-t", "60", expect.any(String)]);
});

it("stops and removes leftover migration containers of any update before stopping the API", async () => {
  const leftover = {
    ...serviceContainer("api", ""),
    id: containerIdOf("leftover"),
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": "api",
      "com.docker.compose.oneoff": "True",
      "org.openmapx.migration": "api",
      "org.openmapx.migration.update": "another-update",
    },
  };
  const ours = {
    ...leftover,
    id: containerIdOf("ours"),
    labels: { ...leftover.labels, "org.openmapx.migration.update": U },
  };
  docker.containers.push(leftover, ours);
  await migrate({ before: behind, exit: 0 });
  const listed = docker.calls.findIndex((args) => args.includes(migrationLabel));
  const stoppedLeftovers = docker.calls.findIndex(
    (args) => args[0] === "stop" && args.includes(leftover.id) && args.includes(ours.id),
  );
  const removed = docker.calls.findIndex(
    (args) => args[0] === "rm" && args.includes(leftover.id) && args.includes(ours.id),
  );
  const stoppedApi = docker.calls.findIndex(
    (args) => args[0] === "stop" && args.includes(apiContainer),
  );
  expect(listed).toBeGreaterThanOrEqual(0);
  expect(stoppedLeftovers).toBeGreaterThan(listed);
  expect(removed).toBeGreaterThan(stoppedLeftovers);
  expect(stoppedApi).toBeGreaterThan(removed);
  expect(docker.containers.map((container) => container.id)).not.toContain(leftover.id);
});

it("after SIGTERM, stops the migration every five seconds until the run ends", async () => {
  const cancel = new AbortController();
  const { helperClock, immediateWaits } = clockEndingRunAfter(30_000);
  const startedAt = clock.t;
  const { result } = await migrate({
    before: behind,
    after: behind,
    hangsForMs: 30_000,
    onStart: () => cancel.abort(),
    signal: cancel.signal,
    clock: helperClock,
  });
  expect(result).toBe("restored");
  expect(immediateWaits()).toBe(0);
  expect(clock.t - startedAt).toBeGreaterThanOrEqual(30_000);
  // One stop per five-second poll, and one after the run ended.
  expect(migrationStops().length).toBeGreaterThan(1);
  expect(migrationStops().length).toBeLessThanOrEqual(30_000 / 5_000 + 2);
});

it("stops the migration as a restoring effect, checked before every stop", async () => {
  const events: string[] = [];
  docker.onCall = (args) => {
    if (args[0] === "stop" && args.includes("-t")) events.push("stop");
  };
  await migrate({
    before: behind,
    after: behind,
    forwardDeadlinePassesAfterMs: 1000,
    restoring: () => events.push("restoring"),
  });
  expect(events).toContain("stop");
  events.forEach((event, index) => {
    if (event === "stop") expect(events[index - 1]).toBe("restoring");
  });
});

it("does not stop the migration once the lease no longer covers the services", async () => {
  const { helperClock } = clockEndingRunAfter(30_000);
  const { result } = await migrate({
    before: behind,
    after: behind,
    hangsForMs: 30_000,
    forwardDeadlinePassesAfterMs: 1000,
    clock: helperClock,
    restoring: () => {
      throw Error("The release helper's lease no longer covers the services");
    },
  });
  expect(migrationStops()).toEqual([]);
  expect(result).toBe("restored");
});
