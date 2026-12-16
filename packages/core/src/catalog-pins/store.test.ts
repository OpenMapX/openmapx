import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { heldTargets } from "../build-artifacts/__fixtures__/held-targets";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "../build-artifacts/private-records";
import { initializeManagedCatalogPins } from "./bootstrap";
import { createCatalogPinSet } from "./generation";
import { listCatalogProposals, readCatalogProposal, retainCatalogProposal } from "./proposals";
import {
  initializeCatalogPins,
  preflightCatalogPinInitialization,
  publishCatalogPinSet,
  readCatalogPinSet,
  readCatalogPins,
} from "./store";

const nativeFs = await vi.importActual<typeof import("node:fs")>("node:fs");
let root: string, docker: string, pinsDir: string;
const transitous = {
  ref: `main@${"a".repeat(40)}`,
  submodules: { "transitland-atlas": "b".repeat(40) },
  lockedAt: "2026-10-23T00:00:00.000Z",
  lockedBy: "fixture",
};
const gbfs = {
  schemaVersion: 1 as const,
  source: "mobilitydata-gbfs" as const,
  commit: "c".repeat(40),
  url: `https://raw.githubusercontent.com/MobilityData/gbfs/${"c".repeat(40)}/systems.csv`,
  sha256: "d".repeat(64),
  lockedAt: transitous.lockedAt,
  lockedBy: "fixture",
};
const first = createCatalogPinSet(transitous, gbfs);
const second = createCatalogPinSet({ ...transitous, comment: "second" }, gbfs);
const proposal = (base: string | null) => ({
  proposalId: randomUUID(),
  baseGenerationId: base,
  pins: second,
  diffDigest: "e".repeat(64),
  sourcePolicyRevision: "f".repeat(64),
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-catalog-pair-"));
  docker = join(root, "infra/docker");
  mkdirSync(join(docker, "data"), { recursive: true, mode: 0o700 });
  pinsDir = join(docker, "catalog-pins");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.renameSync).mockImplementation(nativeFs.renameSync);
  rmSync(root, { recursive: true, force: true });
});

it("reads no selection from a missing or empty store", async () => {
  expect(readCatalogPins(pinsDir)).toBeNull();
  mkdirSync(pinsDir, { mode: 0o700 });
  expect(readCatalogPinSet(root)).toBeNull();
});
it("selects a pair once and keeps an existing selection", async () => {
  expect(await initializeCatalogPins(pinsDir, first)).toEqual(first);
  const pointer = readFileSync(join(pinsDir, "current.json"));
  expect(await initializeCatalogPins(pinsDir, second)).toEqual(first);
  expect(readFileSync(join(pinsDir, "current.json"))).toEqual(pointer);
  expect(readCatalogPinSet(root)).toEqual(first);
});
it("publishes only over the expected generation", async () => {
  await initializeCatalogPins(pinsDir, first);
  await expect(
    publishCatalogPinSet({ pinsDir, pins: second, expectedGenerationId: null }),
  ).rejects.toThrow(/changed/);
  const receipt = await publishCatalogPinSet({
    pinsDir,
    pins: second,
    expectedGenerationId: first.generationId,
  });
  expect(receipt.generationId).toBe(second.generationId);
  expect(readCatalogPins(pinsDir)).toEqual(second);
});
it("keeps the previous selection when the commit check or the pointer rename refuses", async () => {
  await initializeCatalogPins(pinsDir, first);
  await expect(
    publishCatalogPinSet({
      pinsDir,
      pins: second,
      expectedGenerationId: first.generationId,
      beforeCommit: async () => {
        throw Error("lease lost");
      },
    }),
  ).rejects.toThrow(/lease lost/);
  expect(readCatalogPins(pinsDir)).toEqual(first);
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (String(to).endsWith("/current.json")) throw Error("pointer rename refused");
    nativeFs.renameSync(from, to);
  });
  await expect(
    publishCatalogPinSet({ pinsDir, pins: second, expectedGenerationId: first.generationId }),
  ).rejects.toThrow(/refused/);
  expect(readCatalogPins(pinsDir)).toEqual(first);
  expect(nativeFs.readdirSync(pinsDir).filter((name) => name.startsWith(".write-"))).toEqual([]);
});
it("refuses a changed immutable generation and an unsafe store", async () => {
  await initializeCatalogPins(pinsDir, first);
  writeFileSync(join(pinsDir, "generations", `${second.generationId}.json`), "{}", {
    mode: 0o600,
  });
  await expect(
    publishCatalogPinSet({ pinsDir, pins: second, expectedGenerationId: first.generationId }),
  ).rejects.toThrow();
  chmodSync(pinsDir, 0o755);
  expect(() => readCatalogPins(pinsDir)).toThrow(/Directory authority/);
});
it("retains proposals immutably against the current base", async () => {
  await initializeCatalogPins(pinsDir, first);
  expect(() => retainCatalogProposal({ pinsDir, proposal: proposal(null) })).toThrow(
    /base changed/,
  );
  const input = proposal(first.generationId);
  const retained = retainCatalogProposal({ pinsDir, proposal: input });
  expect(retainCatalogProposal({ pinsDir, proposal: input })).toEqual(retained);
  expect(() =>
    retainCatalogProposal({ pinsDir, proposal: { ...input, diffDigest: "1".repeat(64) } }),
  ).toThrow(/Immutable/);
  expect(readCatalogProposal({ pinsDir, proposalId: input.proposalId })).toEqual(retained);
  expect(readCatalogProposal({ pinsDir, proposalId: randomUUID() })).toBeNull();
  // A temporary left by a crash mid-write is not a proposal.
  writeFileSync(join(pinsDir, "proposals", `.write-${randomUUID()}`), "{", { mode: 0o600 });
  expect(listCatalogProposals({ pinsDir }).proposals.map((entry) => entry.proposalId)).toEqual([
    input.proposalId,
  ]);
});
it("reports a checkout's tracked lock files and refuses an incomplete pair", () => {
  expect(preflightCatalogPinInitialization(root)).toBe(false);
  writeFileSync(join(docker, "transitous.lock.json"), JSON.stringify(transitous), { mode: 0o644 });
  expect(() => preflightCatalogPinInitialization(root)).toThrow(/Both legacy/);
  writeFileSync(join(docker, "gbfs-catalog.lock.json"), JSON.stringify(gbfs), { mode: 0o644 });
  expect(preflightCatalogPinInitialization(root)).toBe(true);
});
it("selects a recovery kit's pair as the host CLI and releases its MOTIS lease", async () => {
  await provisionControlDirectories(docker);
  const cli = openControlInstallation({
    infraDir: docker,
    role: "host-cli",
    serviceIds: ["motis"],
  });
  try {
    expect(
      await initializeManagedCatalogPins({ rootDir: root, installation: cli, restored: first }),
    ).toEqual(first);
    expect(heldTargets(docker).includes("motis")).toBe(false);
    expect(
      await initializeManagedCatalogPins({ rootDir: root, installation: cli, restored: second }),
    ).toEqual(first);
  } finally {
    closeControlInstallation(cli);
  }
  const manager = openControlInstallation({
    infraDir: docker,
    role: "data-manager",
    serviceIds: ["motis"],
  });
  try {
    await expect(
      initializeManagedCatalogPins({ rootDir: root, installation: manager, restored: first }),
    ).rejects.toThrow(/host CLI/);
  } finally {
    closeControlInstallation(manager);
  }
});
