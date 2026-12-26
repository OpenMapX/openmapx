import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlInstallation,
  closeControlInstallation,
  controlDigest,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import {
  type CatalogPinSet,
  type CatalogProposal,
  catalogValidationRecordSchema,
  createCatalogPinSet,
  initializeCatalogPins,
  readCatalogPins,
  retainCatalogProposal,
  withCatalogProposalDirectory,
} from "@openmapx/core/catalog-pins";
import type { DataExecutionInput } from "@openmapx/core/data-manager-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataExecutionContext } from "../../src/jobs/execution/runtime.js";
import { CANDIDATE_PROXY_DIRNAME } from "../../src/jobs/transitous/candidate.js";
import { settleInterruptedTransit } from "../../src/jobs/transitous/interrupted.js";
import {
  commitMotisSlotActivation,
  ensureMotisSlotLayout,
  type MotisSlotLayout,
  requestMotisSlot,
} from "../../src/jobs/transitous/slot-state.js";

/** A valid pin pair whose GBFS registry is at the commit of forty `digit`s. */
function pinSet(digit: string): CatalogPinSet {
  const commit = digit.repeat(40),
    lockedAt = "2026-07-15T12:00:00.000Z";
  return createCatalogPinSet(
    {
      ref: `main@${"a".repeat(40)}`,
      submodules: { "transitland-atlas": "a".repeat(40) },
      lockedAt,
      lockedBy: "fixture",
    },
    {
      schemaVersion: 1,
      source: "mobilitydata-gbfs",
      commit,
      url: `https://raw.githubusercontent.com/MobilityData/gbfs/${commit}/systems.csv`,
      sha256: "a".repeat(64),
      lockedAt,
      lockedBy: "fixture",
    },
  );
}

describe("settling a transit job whose worker is gone", () => {
  const digest = "d".repeat(64);
  let root: string,
    dataRoot: string,
    pinsDir: string,
    installation: ControlInstallation,
    layout: MotisSlotLayout,
    active: CatalogPinSet;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "openmapx-interrupted-transit-"));
    dataRoot = join(root, "data");
    mkdirSync(dataRoot, { mode: 0o700 });
    await provisionControlDirectories(root);
    installation = openControlInstallation({
      infraDir: root,
      role: "data-manager",
      serviceIds: ["data-manager"],
    });
    pinsDir = join(root, "catalog-pins");
    vi.stubEnv("CATALOG_PINS_DIR", pinsDir);
    layout = ensureMotisSlotLayout(dataRoot);
    active = await initializeCatalogPins(pinsDir, pinSet("b"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    closeControlInstallation(installation);
    rmSync(root, { recursive: true, force: true });
  });
  const settle = (input: DataExecutionInput) =>
    settleInterruptedTransit(
      {
        dataRoot,
        installation,
        authority: {},
        store: { controlJournal: { pendingRunnerAttempts: () => [] } },
      } as unknown as DataExecutionContext,
      input,
    );
  /** A proposal to select `pins`. */
  const propose = (pins: CatalogPinSet) => {
    const proposalId = randomUUID();
    mkdirSync(join(dataRoot, "motis/proposals", proposalId), { recursive: true, mode: 0o700 });
    return retainCatalogProposal({
      pinsDir,
      proposal: {
        proposalId,
        baseGenerationId: active.generationId,
        pins,
        diffDigest: digest,
        sourcePolicyRevision: digest,
      },
    });
  };
  /** Records that a validation passed `proposal`; returns its id. */
  const validate = (proposal: CatalogProposal) => {
    const validationId = randomUUID(),
      completedAt = new Date().toISOString(),
      inputs = { credentialsRevision: digest, sourcePolicyRevision: digest, overlayDigest: digest };
    const record = catalogValidationRecordSchema.parse({
      version: 1,
      sourceExecution: {
        executor: "data-manager",
        principal: "data-manager",
        executionId: validationId,
        operationKey: `opk1_${"a".repeat(16)}`,
        operationFingerprint: digest,
        fingerprint: digest,
        deadlineAt: 1,
      },
      proposalDigest: controlDigest(proposal),
      runtimeInputs: { ...inputs, requiredKeys: [], configuredKeys: [] },
      validation: {
        ...inputs,
        status: "passed",
        validationId,
        proposalId: proposal.proposalId,
        pinDigest: proposal.pins.generationId,
        diffDigest: digest,
        countries: ["de"],
        slot: "B",
        epoch: validationId,
        manifestHash: digest,
        completedAt,
        expiresAt: completedAt,
      },
    });
    withCatalogProposalDirectory(installation, proposal.proposalId, (directory) =>
      directory.write(`validation-${validationId}.json`, JSON.stringify(record)),
    );
    return validationId;
  };
  const activation = (proposal: CatalogProposal, validationId: string) => ({
    kind: "catalog.activate" as const,
    proposalId: proposal.proposalId,
    validationId,
    expectedGenerationId: active.generationId,
    diffDigest: digest,
    acknowledgeLicenseChanges: false,
  });
  /** Puts the dataset of `datasetEpoch` live, as the last step before its pins. */
  const promote = (datasetEpoch: string) => {
    commitMotisSlotActivation(layout, {
      activeSlot: "B",
      datasetEpoch,
      manifestHash: "f".repeat(64),
      activatedAt: "2026-07-15T12:00:00Z",
    });
    requestMotisSlot(layout, "live", "B", "swap-1");
  };

  it("keeps the job open until MOTIS stopped the import and names the service", async () => {
    requestMotisSlot(layout, "staging", "B", "import-1");
    const report = (slot: string, request: string, phase: string) =>
      writeFileSync(
        join(layout.root, "serving-staging.json"),
        JSON.stringify({ version: 1, role: "staging", slot, request, phase, at: "" }),
      );
    report("B", "import-1", "importing");
    await expect(settle({ kind: "transit-sync", countries: ["de"] })).rejects.toThrow(
      "Waiting for motis-staging to confirm the end of its work on the data of this job",
    );
    const request = readFileSync(join(layout.root, "restart-staging.request"), "utf8").trim();
    report("", request, "waiting");
    await settle({ kind: "transit-sync", countries: ["de"] });
  });

  it("gives the feed proxy the routes of the recorded slot", async () => {
    const recorded = join(layout.slots.A, CANDIDATE_PROXY_DIRNAME),
      proxy = join(dataRoot, "motis-feed-proxy");
    mkdirSync(join(recorded, "conf"), { recursive: true });
    writeFileSync(join(recorded, "conf/default.conf"), "routes of A\n");
    writeFileSync(join(recorded, "feed-proxy-vars.json"), "{}\n");
    await settle({ kind: "transit-sync", countries: ["de"] });
    expect(readFileSync(join(proxy, "conf/default.conf"), "utf8")).toBe("routes of A\n");
    expect(readFileSync(join(proxy, "control/reload.request"), "utf8")).toMatch(/^[a-f0-9]{32} /);
  });

  it("selects the pins of an activation that stopped after its data went live", async () => {
    const proposal = propose(pinSet("c")),
      validationId = validate(proposal);
    promote(validationId);
    await settle(activation(proposal, validationId));
    expect(readCatalogPins(pinsDir)).toEqual(proposal.pins);
    // A repeated attempt finds them selected.
    await settle(activation(proposal, validationId));
    expect(readCatalogPins(pinsDir)).toEqual(proposal.pins);
  });

  it("keeps the pins of an activation that stopped before its data went live", async () => {
    const proposal = propose(pinSet("c")),
      validationId = validate(proposal);
    promote(randomUUID());
    await settle(activation(proposal, validationId));
    expect(readCatalogPins(pinsDir)).toEqual(active);
  });

  it("selects nothing for an activation whose validation passed another proposal", async () => {
    const live = propose(pinSet("c")),
      other = propose(pinSet("9")),
      validationId = validate(live);
    promote(validationId);
    await settle(activation(other, validationId));
    // Nor when only the approved difference is another one.
    await settle({ ...activation(live, validationId), diffDigest: "e".repeat(64) });
    expect(readCatalogPins(pinsDir)).toEqual(active);
  });

  it("keeps the job open while the pins cannot be selected", async () => {
    const proposal = propose(pinSet("c")),
      validationId = validate(proposal);
    promote(validationId);
    writeFileSync(
      join(dataRoot, "motis/proposals", proposal.proposalId, `validation-${validationId}.json`),
      "{",
    );
    await expect(settle(activation(proposal, validationId))).rejects.toThrow(
      "is live, but its catalog pins could not be selected",
    );
  });
});
