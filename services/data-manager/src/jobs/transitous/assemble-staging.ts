import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createMotisPinnedBlobReader,
  PORTABLE_MOTIS_FILENAME,
  producePortableMotisRecipe,
} from "@openmapx/core/build-artifacts/motis-portable";
import { pinnedAtlasCommit, pinnedTransitousCommit } from "@openmapx/core/catalog-pins";
import { parseMotisOsmInput } from "@openmapx/transitous-core";
import { parseFeedCredentialMapJson } from "@openmapx/transitous-core/feed-credentials";
import { verifyAcquiredSources } from "../../data-operations.js";
import {
  CANDIDATE_MANIFEST_FILENAME,
  CANDIDATE_PROXY_DIRNAME,
  createCandidateManifestAsync,
} from "./candidate.js";
import { GTFS_ARCHIVE_RE, resolveTransitousApiKeysPath } from "./internal.js";
import { preserveTransitPending, publishTransitChange } from "./owned-ops.js";
import { checkStagedImport } from "./preflight.js";
import { beginMotisSlotReuse } from "./slot-state.js";
import { readTransitSourceManifest, TRANSIT_SOURCE_MANIFEST_FILENAME } from "./source-manifest.js";
import { streetInput } from "./street-input.js";
import type { StageFn, StageResult } from "./types.js";

// Reuse the inactive slot and its compiled data/ cache. New inputs come from
// the producer and the managed regional download when available. Promotion switches
// the live alias after the staging server has imported and passed its probes.

/** Overwrite `dest` with a hardlink to `src`, falling back to a copy across devices. */
function linkOrCopy(src: string, dest: string): void {
  if (existsSync(dest)) rmSync(dest, { force: true });
  try {
    linkSync(src, dest);
  } catch {
    copyFileSync(src, dest);
  }
}

/** Metadata is rewritten in place by catalog tools; it must never share candidate inodes. */
function copyMetadata(src: string, dest: string): void {
  if (existsSync(dest)) rmSync(dest, { force: true });
  copyFileSync(src, dest);
}

/** Extract the GTFS archive filenames + OSM extract a MOTIS `config.yml` references. */
export function parseConfigInputs(configText: string): { gtfs: string[]; osm?: string } {
  const gtfs = new Set<string>();
  for (const m of configText.matchAll(/^\s*path:\s*["']?([^"'\s]+)["']?\s*$/gm)) {
    if (m[1]) gtfs.add(m[1]);
  }
  return { gtfs: [...gtfs], osm: parseMotisOsmInput(configText) };
}

export const run: StageFn = async (ctx) => {
  const startedAt = ctx.now();
  const start = Date.now();
  const finish = (
    status: StageResult["status"],
    message: string,
    artifacts?: Record<string, unknown>,
  ): StageResult => ({
    stage: "assemble-staging",
    status,
    startedAt,
    finishedAt: ctx.now(),
    durationMs: Date.now() - start,
    message,
    ...(artifacts ? { artifacts } : {}),
  });

  try {
    const outDir = ctx.outDir;
    const configSrc = join(outDir, "config.yml");
    const stagingDir = ctx.motisStagingDataDir;
    if (!existsSync(configSrc)) {
      // An ordinary sync can continue after a skipped stage. Never let it
      // import a previous candidate when generation didn't produce a config.
      if (
        ["config.yml", CANDIDATE_MANIFEST_FILENAME].some((name) =>
          existsSync(join(stagingDir, name)),
        )
      ) {
        return finish(
          "failed",
          "No fresh config.yml was generated. Refusing to reuse a stale MOTIS candidate.",
        );
      }
      return finish("skipped", `no config.yml at ${configSrc}; nothing to assemble`);
    }

    const config = readFileSync(configSrc);
    const { gtfs, osm } = parseConfigInputs(config.toString("utf8"));

    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

    // Resolve only the inputs we will actually use. Files left by an earlier
    // import in the inactive slot cannot satisfy a missing download.
    const missingFeeds = gtfs.filter((feed) => !existsSync(join(outDir, feed)));
    if (!gtfs.length || missingFeeds.length) {
      return finish(
        "failed",
        gtfs.length
          ? `Missing timetable inputs: ${missingFeeds.join(", ")}`
          : "refusing to import/promote an empty timetable",
        { stagingDir, linkedFeeds: 0, missingFeeds },
      );
    }
    const street = osm
      ? streetInput(ctx.dataDir, ctx.slotLayout.slots[ctx.slotLayout.record.activeSlot], osm)
      : undefined;
    const osmSource = street?.source ?? (osm ? "missing" : "none");
    if (ctx.refreshStreet && osm) {
      if (osm !== ctx.refreshStreet.filename || osmSource !== "regional")
        return finish("failed", "MOTIS config requires a different or missing street download.");
      verifyAcquiredSources(ctx.dataDir, ["osm-pbf"], { osm: ctx.refreshStreet.sourceIdentity });
    }
    if (osmSource === "missing") {
      return finish(
        "failed",
        `Missing street extract ${osm} in regional downloads, the feed directory and live slot`,
        {
          stagingDir,
          osm,
          osmSource,
        },
      );
    }
    // Check growth since the preview before replacing the previous slot.
    checkStagedImport(
      stagingDir,
      gtfs.reduce((bytes, feed) => bytes + statSync(join(outDir, feed)).size, 0),
      street?.stat.size ?? 0,
    );
    if (ctx.slotLayout.record.previousHealthySlot) {
      await publishTransitChange(ctx, () => beginMotisSlotReuse(ctx.slotLayout));
    }
    // Stage the exact config whose street reference we checked before slot reuse.
    const configDest = join(stagingDir, "config.yml");
    rmSync(configDest, { force: true });
    writeFileSync(configDest, config, { flag: "wx", mode: 0o600 });
    for (const feed of gtfs) linkOrCopy(join(outDir, feed), join(stagingDir, feed));
    if (street && osm) {
      const target = join(stagingDir, osm);
      // A replacement may race the space check. Never proceed with a different
      // inode (or a symlink) than the one we measured.
      linkOrCopy(street.path, target);
      const current = lstatSync(street.path);
      const staged = lstatSync(target);
      if (
        current.dev !== street.stat.dev ||
        current.ino !== street.stat.ino ||
        current.mtimeMs !== street.stat.mtimeMs ||
        !staged.isFile() ||
        staged.size !== street.stat.size
      )
        throw Error("Street extract changed during staging. Retry the transit sync.");
    }

    // Prune top-level feed archives left over from a previous build that the
    // current config no longer references (keeps the dir matched to the config).
    const referenced = new Set(gtfs);
    for (const entry of readdirSync(stagingDir)) {
      if (GTFS_ARCHIVE_RE.test(entry) && !referenced.has(entry)) {
        rmSync(join(stagingDir, entry), { force: true });
      }
    }

    // Per-feed colouring scripts are optional; attribution is an immutable,
    // required candidate artifact and must have been finalized before assembly.
    const scriptsSrc = join(outDir, "scripts");
    if (existsSync(scriptsSrc)) {
      const scriptsDest = join(stagingDir, "scripts");
      rmSync(scriptsDest, { recursive: true, force: true });
      cpSync(scriptsSrc, scriptsDest, { recursive: true });
    }
    const licenseSrc = join(outDir, "license.json");
    if (!existsSync(licenseSrc)) {
      return finish("failed", `required attribution artifact missing at ${licenseSrc}`);
    }
    copyMetadata(licenseSrc, join(stagingDir, "license.json"));
    const sourceIndexSrc = join(outDir, "gbfs-source-index.json");
    if (existsSync(sourceIndexSrc)) {
      copyMetadata(sourceIndexSrc, join(stagingDir, "gbfs-source-index.json"));
    }
    const transitSourceManifest = join(outDir, TRANSIT_SOURCE_MANIFEST_FILENAME);
    if (!existsSync(transitSourceManifest)) {
      return finish(
        "failed",
        `required transit source manifest missing at ${transitSourceManifest}`,
      );
    }
    copyMetadata(transitSourceManifest, join(stagingDir, TRANSIT_SOURCE_MANIFEST_FILENAME));

    const proxyCandidateSrc = join(outDir, CANDIDATE_PROXY_DIRNAME);
    if (!existsSync(proxyCandidateSrc)) {
      return finish("failed", `required feed-proxy candidate missing at ${proxyCandidateSrc}`);
    }
    const proxyCandidateDest = join(stagingDir, CANDIDATE_PROXY_DIRNAME);
    rmSync(proxyCandidateDest, { recursive: true, force: true });
    cpSync(proxyCandidateSrc, proxyCandidateDest, { recursive: true });

    // Completeness gate: every source the transit source manifest advertises
    // must actually be part of the candidate. Otherwise a config generated
    // with --skip-missing-files could promote a live manifest claiming
    // sources the timetable does not contain.
    const advertised = readTransitSourceManifest(
      join(stagingDir, TRANSIT_SOURCE_MANIFEST_FILENAME),
    );
    const missingAdvertised = advertised.sources
      .map((source) => source.artifact.relativePath)
      .filter((relativePath) => !existsSync(join(stagingDir, relativePath)));
    if (missingAdvertised.length > 0) {
      return finish(
        "failed",
        `source manifest advertises ${missingAdvertised.length} artifact(s) absent from the ` +
          `candidate: ${missingAdvertised.join(", ")}`,
        { stagingDir, missingAdvertised },
      );
    }

    const manifest = await createCandidateManifestAsync(
      stagingDir,
      ctx.jobId,
      ctx.now(),
      ctx.operationsPolicy,
      ctx.abortSignal,
    );

    // Copy fallbacks and other writers can consume space during assembly.
    checkStagedImport(
      stagingDir,
      manifest.artifacts.datasets.reduce((sum, file) => sum + file.sizeBytes, 0),
      osm ? statSync(join(stagingDir, osm)).size : 0,
    );

    // Only the successful real assembly may retain a portable recipe. Unsupported
    // host/operator sources remain usable locally, with an explicit export prerequisite.
    rmSync(join(stagingDir, PORTABLE_MOTIS_FILENAME), { force: true });
    let portableRecipeWritten = false;
    if (ctx.state.catalogPins) {
      try {
        const pins = {
          transitousCommit: pinnedTransitousCommit(ctx.state.catalogPins.transitous),
          atlasCommit: pinnedAtlasCommit(ctx.state.catalogPins.transitous),
        };
        const keysPath = resolveTransitousApiKeysPath(ctx.apiKeysPath);
        const credentials = existsSync(keysPath)
          ? parseFeedCredentialMapJson(readFileSync(keysPath, "utf8"))
          : {};
        await producePortableMotisRecipe({
          stagingDir,
          pins,
          credentials,
          readBlob: createMotisPinnedBlobReader(
            ctx.state.catalogDir ?? ctx.catalogDir,
            pins,
            ctx.abortSignal,
          ),
          signal: ctx.abortSignal,
        });
        portableRecipeWritten = true;
      } catch {
        ctx.abortSignal.throwIfAborted();
        ctx.logger.warn(
          "assemble-staging: portable export unavailable; supported pinned nonsecret source metadata and destination credential bindings are required",
        );
      }
    }

    return finish(
      "succeeded",
      `assembled ${gtfs.length} feed(s) into ${stagingDir}${osm ? `; osm ${osmSource}` : ""}`,
      {
        stagingDir,
        linkedFeeds: gtfs.length,
        missingFeeds,
        osm: osm ?? null,
        osmSource,
        candidateEpoch: manifest.epoch,
        portableRecipeWritten,
        ...(!portableRecipeWritten
          ? {
              portableExportPrerequisite:
                "Rebuild with supported pinned, nonsecret source metadata and credential bindings",
            }
          : {}),
        configHash: manifest.artifacts.config.sha256,
        licenseHash: manifest.artifacts.license.sha256,
      },
    );
  } catch (error) {
    preserveTransitPending(ctx, error);
    const err = error as Error;
    return {
      stage: "assemble-staging",
      status: "failed",
      startedAt,
      finishedAt: ctx.now(),
      durationMs: Date.now() - start,
      message: err.message,
      error: { message: err.message, stack: err.stack },
    };
  }
};
