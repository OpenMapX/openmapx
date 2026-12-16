/** Immutable catalog proposals in the pin store; retaining one never selects active pins. */

import { controlDigest } from "../build-artifacts/control-records";
import type { AnchoredDirectory } from "../build-artifacts/filesystem";
import { canonicalJson } from "../ops/canonical-json";
import { parseCatalogPinSet } from "./generation";
import { pinnedAtlasCommit } from "./pinned-commits";
import {
  type CatalogProposal,
  type CatalogProposalInput,
  catalogProposalEnvelopePayloadSchema,
  catalogProposalInputSchema,
} from "./proposal-schemas";
import { readCatalogPins, withCatalogPinsDirectory } from "./store";

export const MAX_CATALOG_PROPOSAL_BYTES = 768 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function withProposalDirectory<T>(
  pinsDir: string,
  create: boolean,
  run: (directory: AnchoredDirectory) => T,
): T {
  return withCatalogPinsDirectory(pinsDir, create, (pins) => {
    if (!pins)
      throw Object.assign(Error("Catalog pin store is missing"), { code: "ENOENT" as const });
    const directory = pins.directory("proposals", create, true);
    try {
      return run(directory);
    } finally {
      directory.close();
    }
  });
}
function decode(bytes: Buffer): CatalogProposal {
  const value = catalogProposalEnvelopePayloadSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (value.proposal.state !== "proposed") throw Error("Foreign catalog proposal");
  parseCatalogPinSet(value.proposal.pins);
  return value.proposal;
}
export function readCatalogProposal(input: {
  pinsDir: string;
  proposalId: string;
}): CatalogProposal | null {
  const id = catalogProposalInputSchema.shape.proposalId.parse(input.proposalId);
  try {
    return withProposalDirectory(input.pinsDir, false, (directory) =>
      decode(directory.read(`${id}.json`, MAX_CATALOG_PROPOSAL_BYTES)),
    );
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
export function retainCatalogProposal(input: {
  pinsDir: string;
  proposal: CatalogProposalInput;
  now?: Date;
}): CatalogProposal {
  const proposal = catalogProposalInputSchema.parse(input.proposal);
  parseCatalogPinSet(proposal.pins);
  pinnedAtlasCommit(proposal.pins.transitous);
  return withProposalDirectory(input.pinsDir, true, (directory) => {
    const name = `${proposal.proposalId}.json`;
    let existing: CatalogProposal | null = null;
    try {
      existing = decode(directory.read(name, MAX_CATALOG_PROPOSAL_BYTES));
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (existing) {
      const { state: _state, createdAt: _time, ...original } = existing;
      if (controlDigest(original) !== controlDigest(proposal))
        throw Error("Immutable catalog proposal changed");
      return existing;
    }
    if ((readCatalogPins(input.pinsDir)?.generationId ?? null) !== proposal.baseGenerationId)
      throw Error("Catalog proposal base changed");
    if (directory.listBounded(4096).length >= 4096)
      throw Error("Catalog proposal capacity reached");
    const retained: CatalogProposal = {
      ...proposal,
      state: "proposed",
      createdAt: (input.now ?? new Date()).toISOString(),
    };
    const bytes = canonicalJson({ version: 1, proposal: retained });
    if (Buffer.byteLength(bytes, "utf8") > MAX_CATALOG_PROPOSAL_BYTES)
      throw Error("Catalog proposal exceeds its byte limit");
    // A temporary write then a rename, so a crash never leaves a torn record.
    directory.write(name, bytes);
    return retained;
  });
}
/** Bounded metadata only; selecting a proposal separately re-reads and re-checks it. */
export function listCatalogProposals(input: { pinsDir: string; offset?: number }) {
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 4096)
    throw Error("Invalid catalog proposal offset");
  try {
    return withProposalDirectory(input.pinsDir, false, (directory) => {
      const ids = directory
        .listBounded(4096)
        .filter((name) => !name.startsWith("."))
        .sort();
      const proposals = ids.slice(offset, offset + 100).map((name) => {
        const id = catalogProposalInputSchema.shape.proposalId.parse(name.replace(/\.json$/, ""));
        if (name !== `${id}.json`) throw Error("Unexpected catalog proposal record");
        const proposal = decode(directory.read(name, MAX_CATALOG_PROPOSAL_BYTES));
        if (proposal.proposalId !== id) throw Error("Catalog proposal filename mismatch");
        const { pins, ...metadata } = proposal;
        const atlasCommit = pinnedAtlasCommit(pins.transitous);
        return {
          ...metadata,
          catalogRevisionId: pins.generationId,
          transitousRef: pins.transitous.ref,
          atlasCommit,
          gbfsCommit: pins.gbfs.commit,
        };
      });
      return {
        proposals,
        total: ids.length,
        offset,
        nextOffset: offset + proposals.length < ids.length ? offset + proposals.length : null,
      };
    });
  } catch (error) {
    if (missing(error)) return { proposals: [], total: 0, offset, nextOffset: null };
    throw error;
  }
}
