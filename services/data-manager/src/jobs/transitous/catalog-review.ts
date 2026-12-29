/** Paired proposal resolution. Validation and activation consume the same retained intent. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  assertDataManagerTerminal,
  type ControlInstallation,
  controlDigest,
} from "@openmapx/core/build-artifacts";
import {
  type CatalogProposal,
  type CatalogRuntimeInputs,
  catalogProposalInputSchema,
  createCatalogPinSet,
  listCatalogProposals,
  parseCatalogPinSet,
  pinnedAtlasCommit,
  pinnedTransitousCommit,
  readCatalogPins,
  readCatalogProposal,
  readCatalogValidation,
  readCurrentCatalogValidation,
  retainCatalogProposal,
  sameCatalogRuntimeInputs,
  scopeCatalogRuntimeInputs,
} from "@openmapx/core/catalog-pins";
import { safeFetchTextResponse } from "@openmapx/core/http/safe-download";
import { canonicalJson } from "@openmapx/core/ops";
import {
  type CatalogFeedDiff,
  catalogCompilerSettings,
  catalogDiffPage,
  catalogReviewInputDigests,
  fetchPinnedGbfsCatalog,
  parseCatalogGbfsRows,
  readAtlasFeedSnapshot,
  readCatalogFeedSnapshot,
  resolveGbfsCatalogCandidate,
  reviewCatalogPair,
} from "@openmapx/transitous-core";
import { execa } from "execa";
import z from "zod/v4";
import {
  AnchoredDirectory,
  identity,
  sameInode,
} from "../../../../../packages/core/src/build-artifacts/filesystem";
import { installationState } from "../../../../../packages/core/src/build-artifacts/private-records";
import type { DataJobActor } from "../execution/api.js";
import { runLocalDataExecution } from "../execution/local.js";
import type { DataExecutionStore } from "../execution/store.js";
import { readFeedOverlay } from "../transitous-feeds-overlay.js";
import { CANDIDATE_MANIFEST_FILENAME } from "./candidate.js";
import {
  CatalogBumpError,
  lockFromCandidate,
  resolveCatalogBumpCandidate,
} from "./catalog-bump.js";
import { inspectCatalogRuntimeInputs } from "./catalog-inputs.js";
import { catalogPinsDir, resolveTransitOverlayPath } from "./internal.js";
import { type MotisOperationsPolicy, transitAllowedCountries } from "./operations-profile.js";
import { readMotisSlotState } from "./slot-state.js";

const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_GIT_CONCURRENCY = 16;

function createConcurrencyLimiter(maxConcurrency: number, signal?: AbortSignal) {
  let active = 0;
  const waiters: Array<() => void> = [];
  const onAbort = () => {
    while (waiters.length > 0) waiters.shift()?.();
  };
  if (signal && !signal.aborted) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    while (active >= maxConcurrency) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
      signal?.throwIfAborted();
    }
    active += 1;
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}
const resolutionSchema = z.strictObject({
  version: z.literal(1),
  branch: z
    .string()
    .max(215)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/),
  proposal: catalogProposalInputSchema,
  overlayDigest: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.iso.datetime({ offset: true }),
});
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const safeUpstreamFetch: typeof fetch = async (input, init) => {
  const response = await safeFetchTextResponse(String(input), {
    maxBytes: new URL(String(input)).hostname === "api.github.com" ? 65536 : 32 * 1024 * 1024,
    timeoutMs: 30000,
    signal: init?.signal ?? undefined,
    maxRedirects: 0,
    allowPrivateHosts: [],
    headers: Object.fromEntries(new Headers(init?.headers)),
  });
  if (response.finalUrl !== String(input)) throw Error("Catalog upstream changed its fixed URL");
  return new Response(response.text, { status: response.status, headers: response.headers });
};

/** Dependencies are the literal installed service, not values or callbacks from a request. */
export function createCatalogReviewService(options: {
  dataDir: string;
  installation: ControlInstallation;
  /** Data-manager's own execution rows, where a validation's terminal is read. */
  executions: Pick<DataExecutionStore, "lookup">;
  operationsPolicy: MotisOperationsPolicy;
}) {
  const state = installationState(options.installation);
  if (options.installation.role !== "data-manager" || state.fixedChildId)
    throw Error("Original Data Manager installation required");
  const expected = new AnchoredDirectory(state.dataRoot),
    actual = new AnchoredDirectory(options.dataDir);
  try {
    if (!sameInode(identity(expected.stat), identity(actual.stat)))
      throw Error("Foreign catalog review data root");
  } finally {
    expected.close();
    actual.close();
  }
  function directory<T>(
    proposalId: string,
    create: boolean,
    run: (directory: AnchoredDirectory) => T,
  ): T {
    const id = catalogProposalInputSchema.shape.proposalId.parse(proposalId),
      opened: AnchoredDirectory[] = [];
    try {
      let root = new AnchoredDirectory(options.dataDir);
      opened.push(root);
      for (const name of ["motis", "proposals", id]) {
        root = root.directory(name, create, name !== "motis");
        opened.push(root);
      }
      return run(root);
    } finally {
      for (const root of opened.reverse()) root.close();
    }
  }
  function sourceSnapshot() {
    const overlay = readFeedOverlay(resolveTransitOverlayPath(options.dataDir));
    return {
      overlay,
      ...catalogReviewInputDigests(
        options.operationsPolicy,
        overlay,
        catalogCompilerSettings(process.env),
      ),
    };
  }
  function retainedResolution(proposalId: string) {
    try {
      return directory(proposalId, false, (dir) => {
        const value = resolutionSchema.parse(
          JSON.parse(dir.read("resolution.json", 768 * 1024).toString("utf8")),
        );
        if (value.proposal.proposalId !== proposalId) throw Error("Foreign catalog resolution");
        parseCatalogPinSet(value.proposal.pins);
        const bytes = dir.read("diff.json", MAX_DIFF_BYTES);
        if (createHash("sha256").update(bytes).digest("hex") !== value.proposal.diffDigest)
          throw Error("Retained catalog diff changed");
        return value;
      });
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  function readProposal(proposalId: string): CatalogProposal {
    const proposal = readCatalogProposal({ pinsDir: catalogPinsDir(), proposalId });
    if (!proposal) throw Error("Catalog proposal is unavailable");
    return proposal;
  }
  async function resolveCatalogProposal(input: {
    branch: string;
    signal?: AbortSignal;
    proposalId?: string;
    actor: DataJobActor;
  }): Promise<CatalogProposal> {
    const branch = resolutionSchema.shape.branch.parse(input.branch),
      proposalId = input.proposalId ?? randomUUID();
    return runLocalDataExecution(
      { kind: "transit-proposal", proposalId },
      async () => {
        input.signal?.throwIfAborted();
        let resolution = retainedResolution(proposalId);
        if (resolution && resolution.branch !== branch)
          throw Error("Original catalog branch changed");
        if (!resolution) {
          const selected = readCatalogPins(catalogPinsDir()),
            active = { active: selected, catalogRevisionId: selected?.generationId ?? null },
            snapshot = sourceSnapshot();
          const catalogDir = join(options.dataDir, ".transitous-catalog");
          const candidate = await resolveCatalogBumpCandidate({ catalogDir, branch });
          const gbfs = await resolveGbfsCatalogCandidate(
            "catalog-review",
            safeUpstreamFetch,
            () => new Date(),
            input.signal,
          );
          const pins = createCatalogPinSet(
            lockFromCandidate(
              candidate,
              "catalog-review",
              "Proposed for explicit source/license review",
            ),
            gbfs.lock,
          );
          const gitAt = async (directory: string, args: string[], signal = input.signal) =>
            (
              await execa("git", ["-c", `safe.directory=${directory}`, "-C", directory, ...args], {
                cancelSignal: signal,
                timeout: 30000,
                maxBuffer: 16 * 1024 * 1024,
              })
            ).stdout;
          const atlasDir = join(catalogDir, "transitland-atlas");
          const maxGbfsAdditions = catalogCompilerSettings(
            process.env,
          ).MOTIS_GBFS_CATALOG_MAX_ADDITIONS;
          if (maxGbfsAdditions === undefined)
            throw new Error("Catalog compiler settings lack MOTIS_GBFS_CATALOG_MAX_ADDITIONS");
          const atlasCommits = [
            ...new Set([
              candidate.transitlandAtlasSha,
              ...(active.active ? [pinnedAtlasCommit(active.active.transitous)] : []),
            ]),
          ];
          if (!existsSync(join(atlasDir, ".git")))
            throw new CatalogBumpError(
              "SUBMODULE_CACHE_UNAVAILABLE",
              "Initialize the pinned catalog and Atlas cache before proposing updates",
            );
          for (const commit of atlasCommits) {
            try {
              await gitAt(atlasDir, ["cat-file", "-e", `${commit}^{commit}`]);
            } catch (error) {
              if (![1, 128].includes((error as { exitCode?: number }).exitCode ?? -1)) throw error;
              await gitAt(atlasDir, ["fetch", "--no-tags", "--depth=1", "origin", commit]);
              await gitAt(atlasDir, ["cat-file", "-e", `${commit}^{commit}`]);
            }
          }
          const snapshotAbort = new AbortController();
          const onParentAbort = () => snapshotAbort.abort(input.signal?.reason);
          if (input.signal) {
            if (input.signal.aborted) snapshotAbort.abort(input.signal.reason);
            else input.signal.addEventListener("abort", onParentAbort, { once: true });
          }
          const snapshotSignal = snapshotAbort.signal;
          const limitGit = createConcurrencyLimiter(MAX_SNAPSHOT_GIT_CONCURRENCY, snapshotSignal);
          const snapshotOptions = { signal: snapshotSignal, limit: limitGit };
          const snapshotGit = (args: string[]) => gitAt(catalogDir, args, snapshotSignal);
          const snapshotAtlasGit = (args: string[]) => gitAt(atlasDir, args, snapshotSignal);
          let hasSnapshotError = false;
          let firstSnapshotError: unknown;
          const failFast = <T>(promise: Promise<T>): Promise<T> =>
            promise.catch((error: unknown) => {
              if (!hasSnapshotError) {
                hasSnapshotError = true;
                firstSnapshotError = error;
              }
              snapshotAbort.abort(error);
              throw error;
            });
          let settledSnapshots: [
            PromiseSettledResult<Awaited<ReturnType<typeof readCatalogFeedSnapshot>>>,
            PromiseSettledResult<Awaited<ReturnType<typeof readCatalogFeedSnapshot>>>,
            PromiseSettledResult<string | null>,
            PromiseSettledResult<Awaited<ReturnType<typeof readAtlasFeedSnapshot>>>,
            PromiseSettledResult<Awaited<ReturnType<typeof readAtlasFeedSnapshot>>>,
          ];
          try {
            settledSnapshots = await Promise.allSettled([
              failFast(
                active.active
                  ? readCatalogFeedSnapshot(
                      pinnedTransitousCommit(active.active.transitous),
                      snapshotGit,
                      snapshotOptions,
                    )
                  : Promise.resolve(new Map()),
              ),
              failFast(
                readCatalogFeedSnapshot(candidate.transitousSha, snapshotGit, snapshotOptions),
              ),
              failFast(
                active.active
                  ? fetchPinnedGbfsCatalog(active.active.gbfs, safeUpstreamFetch, snapshotSignal)
                  : Promise.resolve(null),
              ),
              failFast(
                active.active
                  ? readAtlasFeedSnapshot(
                      pinnedAtlasCommit(active.active.transitous),
                      snapshotAtlasGit,
                      snapshotOptions,
                    )
                  : Promise.resolve(new Map()),
              ),
              failFast(
                readAtlasFeedSnapshot(
                  candidate.transitlandAtlasSha,
                  snapshotAtlasGit,
                  snapshotOptions,
                ),
              ),
            ]);
          } finally {
            input.signal?.removeEventListener("abort", onParentAbort);
          }
          if (hasSnapshotError) throw firstSnapshotError;
          if (
            settledSnapshots[0].status !== "fulfilled" ||
            settledSnapshots[1].status !== "fulfilled" ||
            settledSnapshots[2].status !== "fulfilled" ||
            settledSnapshots[3].status !== "fulfilled" ||
            settledSnapshots[4].status !== "fulfilled"
          ) {
            throw Error("Catalog snapshot resolution failed unexpectedly");
          }
          const previousFeeds = settledSnapshots[0].value;
          const nextFeeds = settledSnapshots[1].value;
          const previousGbfs = settledSnapshots[2].value;
          const previousAtlas = settledSnapshots[3].value;
          const nextAtlas = settledSnapshots[4].value;
          const diff = reviewCatalogPair({
            previousAtlas,
            nextAtlas,
            previousFeeds,
            nextFeeds,
            previousGbfsRows: previousGbfs ? parseCatalogGbfsRows(previousGbfs) : [],
            nextGbfsRows: gbfs.rows,
            countries: transitAllowedCountries(options.operationsPolicy),
            quarantine: snapshot.overlay?.quarantine ?? [],
            maxAdditions: Number.parseInt(maxGbfsAdditions, 10),
          });
          // Preflight every complete row before retaining a proposal that the
          // bounded review endpoint could not actually display.
          for (let offset = 0; offset < diff.total; ) {
            const page = catalogDiffPage(diff, offset);
            if (page.nextOffset === null) break;
            offset = page.nextOffset;
          }
          const bytes = canonicalJson(diff);
          if (Buffer.byteLength(bytes, "utf8") > MAX_DIFF_BYTES)
            throw Error("Catalog review exceeds its byte limit");
          if (canonicalJson(snapshot) !== canonicalJson(sourceSnapshot()))
            throw Error("Catalog source policy changed during resolution");
          resolution = resolutionSchema.parse({
            version: 1,
            branch,
            proposal: {
              proposalId,
              baseGenerationId: active.catalogRevisionId,
              pins,
              diffDigest: createHash("sha256").update(bytes).digest("hex"),
              sourcePolicyRevision: snapshot.sourcePolicyRevision,
            },
            overlayDigest: snapshot.overlayDigest,
            createdAt: new Date().toISOString(),
          });
          directory(proposalId, true, (dir) => {
            dir.write("diff.json", bytes, true);
            const envelope = canonicalJson(resolution);
            if (Buffer.byteLength(envelope, "utf8") > 768 * 1024)
              throw Error("Catalog resolution exceeds its byte limit");
            dir.write("resolution.json", envelope, true);
          });
        }
        input.signal?.throwIfAborted();
        retainCatalogProposal({ pinsDir: catalogPinsDir(), proposal: resolution.proposal });
        return readProposal(proposalId);
      },
      input.actor,
    );
  }
  function reviewPage(proposalId: string, offset = 0) {
    const resolution = retainedResolution(proposalId);
    if (!resolution) throw Error("Catalog proposal resolution is unavailable");
    return directory(proposalId, false, (dir) => ({
      ...catalogDiffPage(
        JSON.parse(dir.read("diff.json", MAX_DIFF_BYTES).toString("utf8")) as CatalogFeedDiff,
        offset,
      ),
      digest: resolution.proposal.diffDigest,
    }));
  }
  async function reviewState(query: {
    proposalId?: string;
    offset?: number;
    diffOffset?: number;
    validationId?: string;
  }) {
    const pinsDir = catalogPinsDir(),
      pins = readCatalogPins(pinsDir),
      active = { active: pins, catalogRevisionId: pins?.generationId ?? null },
      page = listCatalogProposals({ pinsDir, offset: query.offset ?? 0 }),
      proposal = query.proposalId
        ? readCatalogProposal({ pinsDir, proposalId: query.proposalId })
        : null,
      diff = proposal ? reviewPage(proposal.proposalId, query.diffOffset ?? 0) : null;
    let validationInputs: CatalogRuntimeInputs | null = null,
      blocker: string | null = null;
    if (proposal)
      try {
        if (process.env.MOTIS_GBFS_CATALOG_ENABLED !== "true")
          throw Error("Enable the paired GBFS compiler before validation");
        validationInputs = await inspectCatalogRuntimeInputs({
          dataDir: options.dataDir,
          policy: options.operationsPolicy,
          pins: proposal.pins,
        });
      } catch {
        blocker =
          "Catalog validation needs the paired GBFS compiler, readable feed credentials and the pinned catalog cache. Check the Data Manager settings and its log.";
      }
    let validation: import("@openmapx/core/catalog-pins").CatalogValidation | null = null,
      validationEligible = false;
    if (proposal && query.validationId) {
      try {
        const retained = readCatalogValidation(
          options.installation,
          proposal.proposalId,
          query.validationId,
        );
        validation = retained.validation;
        if (validation.status === "passed") {
          const row = await options.executions.lookup(retained.sourceExecution.operationKey),
            completed = row
              ? assertDataManagerTerminal(retained.sourceExecution, row.status)
              : null,
            pointer = readCurrentCatalogValidation(options.installation),
            slots = readMotisSlotState(options.dataDir);
          if (
            completed?.status !== "succeeded" ||
            completed.result?.kind !== "catalog.validate" ||
            completed.result.status !== "passed" ||
            pointer?.selected?.validationId !== validation.validationId ||
            pointer.selected.validationDigest !== controlDigest(retained) ||
            Date.now() >= Date.parse(validation.expiresAt) ||
            controlDigest(proposal) !== retained.proposalDigest ||
            proposal.baseGenerationId !== active.catalogRevisionId ||
            !validationInputs ||
            !sameCatalogRuntimeInputs(
              retained.runtimeInputs,
              scopeCatalogRuntimeInputs(validationInputs, validation.countries),
            ) ||
            !slots ||
            slots.activeSlot === validation.slot
          )
            throw Error("Catalog validation is stale, incomplete or already activated");
          const candidate = new AnchoredDirectory(
            realpathSync(join(options.dataDir, "motis", "slots", validation.slot)),
          );
          try {
            if (
              createHash("sha256")
                .update(candidate.read(CANDIDATE_MANIFEST_FILENAME, 32 * 1024 * 1024, false))
                .digest("hex") !== validation.manifestHash
            )
              throw Error("Validated slot changed");
          } finally {
            candidate.close();
          }
          validationEligible = true;
        } else blocker = validation.reason;
      } catch {
        blocker ??=
          "Validation is incomplete, stale or its slot was reused. Run a fresh validation before activation.";
      }
    }
    return {
      ...active,
      allowedCountries: transitAllowedCountries(options.operationsPolicy),
      page,
      proposal,
      diff,
      validation,
      execution: null,
      validationInputs,
      validationEligible,
      blocker,
    };
  }
  return { resolveCatalogProposal, readProposal, reviewPage, sourceSnapshot, reviewState };
}
