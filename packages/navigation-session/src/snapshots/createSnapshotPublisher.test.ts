import type { MobileNavigationSession, NativeSnapshot } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { groundSessionFixture } from "../testing/groundFixture";
import { createSnapshotPublisher, PROGRESS_INTERVAL_MS } from "./createSnapshotPublisher";

function harness() {
  const shown: NativeSnapshot[] = [];
  const page = { connected: true };
  let now = 1_700_000_100_000;
  let session: MobileNavigationSession | null = null;
  const publish = createSnapshotPublisher({
    repository: { loadActive: async () => session },
    page: { show: (snapshot) => page.connected && shown.push(snapshot) > 0 },
    now: () => now,
  });
  return {
    page,
    revisions: () => shown.map(({ revision }) => revision),
    types: () => shown.map(({ type }) => type),
    advance: (ms: number) => {
      now += ms;
    },
    /** Commits this revision and publishes the trip. */
    async commit(revision: number, { immediate = false, status = "active" as const } = {}) {
      session = groundSessionFixture({ status, revision });
      return (await publish(immediate))?.revision;
    },
    publish,
  };
}

describe("createSnapshotPublisher", () => {
  it("shows progress at most once a second at 5 Hz, and always returns the trip", async () => {
    const { commit, revisions, advance } = harness();
    for (let revision = 1; revision <= 25; revision += 1) {
      expect(await commit(revision)).toBe(revision);
      advance(200);
    }
    expect(revisions()).toEqual([1, 6, 11, 16, 21]);
  });

  it("shows everything at once when something important has changed", async () => {
    const { commit, types, advance } = harness();
    await commit(1);
    await commit(2, { immediate: true });
    // The page knows it all now, so progress has time again.
    advance(PROGRESS_INTERVAL_MS - 1);
    await commit(3);
    expect(types()).toEqual(["progress", "full"]);
  });

  it("keeps nothing for a page that is not there", async () => {
    const { commit, page, revisions, advance } = harness();
    page.connected = false;
    for (let revision = 1; revision <= 10; revision += 1) {
      await commit(revision);
      advance(100);
    }
    page.connected = true;
    // Old positions would move the user backwards, and the next one need not wait.
    await commit(11);
    expect(revisions()).toEqual([11]);
  });

  it("goes on after the clock was set back", async () => {
    const { commit, revisions, advance } = harness();
    await commit(1);
    advance(-3_600_000);
    await commit(2);
    expect(revisions()).toEqual([1, 2]);
  });

  it("shows neither the lack of a trip nor one that has not started", async () => {
    const { commit, publish, revisions } = harness();
    expect(await publish(true)).toBeNull();
    expect(await commit(1, { immediate: true, status: "preparing" as never })).toBe(1);
    expect(revisions()).toEqual([]);
  });
});
