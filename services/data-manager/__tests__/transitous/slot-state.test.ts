import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aliasSlot,
  awaitMotisSlot,
  commitMotisSlotActivation,
  ensureMotisSlotLayout,
  inactiveSlot,
  MotisServingFailed,
  MotisServingTimeout,
  readMotisSlotState,
  requestMotisSlot,
  settleMotisSlots,
} from "../../src/jobs/transitous/slot-state.js";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function fixture() {
  root = mkdtempSync(join(tmpdir(), "openmapx-motis-slots-"));
  return ensureMotisSlotLayout(root);
}

describe("MOTIS two-slot state", () => {
  it("refuses a slot-state symlink and oversized records", () => {
    const layout = fixture();
    const dataDir = dirname(layout.root);
    const foreign = join(dataDir, "foreign.json");
    writeFileSync(foreign, JSON.stringify({ schemaVersion: 1, activeSlot: "B" }));
    rmSync(layout.statePath);
    symlinkSync(foreign, layout.statePath);
    expect(() => readMotisSlotState(dataDir)).toThrow();
    rmSync(layout.statePath);
    writeFileSync(
      layout.statePath,
      JSON.stringify({ schemaVersion: 1, activeSlot: "B", padding: "x".repeat(65536) }),
    );
    expect(() => readMotisSlotState(dataDir)).toThrow(/size limit/);
  });
  it("opens a fresh layout with live on slot A and no staging alias", () => {
    const layout = fixture();
    expect(aliasSlot(layout, "live")).toBe("A");
    expect(aliasSlot(layout, "staging")).toBeNull();
    expect(inactiveSlot(layout)).toBe("B");
  });

  it("refuses a plain directory where an alias belongs", () => {
    root = mkdtempSync(join(tmpdir(), "openmapx-motis-slots-directory-"));
    mkdirSync(join(root, "motis", "live"), { recursive: true });
    expect(() => ensureMotisSlotLayout(root as string)).toThrow(/must be a slot alias/);
  });

  it("writes the request before the alias and persists the proven epoch", () => {
    const layout = fixture();
    requestMotisSlot(layout, "live", "B", "swap-1");
    expect(readFileSync(join(layout.root, "restart-live.request"), "utf-8")).toBe("swap-1\n");
    expect(aliasSlot(layout, "live")).toBe("B");
    requestMotisSlot(layout, "staging", "A", "start-1");
    requestMotisSlot(layout, "staging", null, "stop-1");
    expect(aliasSlot(layout, "staging")).toBeNull();
    requestMotisSlot(layout, "live", undefined, "restart-1");
    expect(aliasSlot(layout, "live")).toBe("B");
    expect(() => requestMotisSlot(layout, "live", "A", "../escape")).toThrow(/Invalid/);

    const record = commitMotisSlotActivation(layout, {
      activeSlot: "B",
      datasetEpoch: "epoch-2",
      manifestHash: "hash-2",
      activatedAt: "2026-07-15T12:00:00Z",
    });
    expect(record).toMatchObject({
      activeSlot: "B",
      previousHealthySlot: "A",
      datasetEpoch: "epoch-2",
    });
    expect(existsSync(layout.statePath)).toBe(true);
  });

  it("recovers a crash after the flip to the last recorded healthy slot and stops staging", () => {
    const layout = fixture();
    requestMotisSlot(layout, "live", "B", "swap-1");
    requestMotisSlot(layout, "staging", "A", "start-1");
    const reopened = ensureMotisSlotLayout(dirname(layout.root));
    expect(aliasSlot(reopened, "live")).toBe("A");
    expect(aliasSlot(reopened, "staging")).toBeNull();
  });

  it("puts MOTIS back on the recorded slot after a job died and waits for both wrappers", () => {
    const layout = fixture(),
      dataDir = dirname(layout.root);
    const report = (role: "live" | "staging", slot: string, request: string, phase: string) =>
      writeFileSync(
        join(layout.root, `serving-${role}.json`),
        JSON.stringify({ version: 1, role, slot, request, phase, at: "2026-07-15T12:00:00Z" }),
      );
    const requested = (role: "live" | "staging") =>
      readFileSync(join(layout.root, `restart-${role}.request`), "utf-8").trim();
    // MOTIS never ran here, so nothing can be left of it.
    expect(settleMotisSlots(dataDir)).toEqual([]);

    // The job died after both containers took up the other slot.
    requestMotisSlot(layout, "staging", "B", "import-1");
    report("staging", "B", "import-1", "importing");
    requestMotisSlot(layout, "live", "B", "swap-1");
    report("live", "B", "swap-1", "importing");
    expect(settleMotisSlots(dataDir)).toEqual(["live", "staging"]);
    expect(aliasSlot(layout, "live")).toBe("A");
    expect(aliasSlot(layout, "staging")).toBeNull();
    // Reports about the dead job's requests confirm nothing, and a repeated
    // attempt waits for the same requests.
    const [live, staging] = [requested("live"), requested("staging")];
    report("staging", "", "import-1", "waiting");
    report("live", "A", "swap-1", "serving");
    expect(settleMotisSlots(dataDir)).toEqual(["live", "staging"]);
    expect([requested("live"), requested("staging")]).toEqual([live, staging]);
    report("staging", "", staging, "waiting");
    expect(settleMotisSlots(dataDir)).toEqual(["live"]);
    report("live", "A", live, "importing");
    expect(settleMotisSlots(dataDir)).toEqual([]);
  });

  it("counts only a wrapper report naming the request and the slot", async () => {
    const layout = fixture();
    const report = (state: Record<string, string>) =>
      writeFileSync(
        join(layout.root, "serving-live.json"),
        JSON.stringify({ version: 1, role: "live", at: "2026-07-15T12:00:00Z", ...state }),
      );
    const wait = (until: "acted" | "serving", deadline = Date.now() + 1000) =>
      awaitMotisSlot(layout, "live", "B", { request: "swap-1", until, deadline, pollMs: 5 });
    // An earlier request on the same slot, then this request on the old slot.
    report({ slot: "B", request: "swap-0", phase: "serving" });
    await expect(wait("serving", Date.now())).rejects.toBeInstanceOf(MotisServingTimeout);
    report({ slot: "A", request: "swap-1", phase: "serving" });
    await expect(wait("serving", Date.now())).rejects.toBeInstanceOf(MotisServingTimeout);
    report({ slot: "B", request: "swap-1", phase: "importing" });
    expect((await wait("acted")).phase).toBe("importing");
    await expect(wait("serving", Date.now())).rejects.toBeInstanceOf(MotisServingTimeout);
    report({ slot: "B", request: "swap-1", phase: "failed" });
    await expect(wait("serving")).rejects.toBeInstanceOf(MotisServingFailed);
    report({ slot: "B", request: "swap-1", phase: "serving" });
    expect((await wait("serving")).phase).toBe("serving");
    report({ slot: "", request: "stop-1", phase: "waiting" });
    expect(
      (
        await awaitMotisSlot(layout, "live", null, {
          request: "stop-1",
          until: "acted",
          deadline: Date.now(),
        })
      ).slot,
    ).toBe("");
  });
});
