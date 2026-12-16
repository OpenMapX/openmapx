/**
 * What a catalog validation consumes, read by Data Manager from its own
 * environment, mounts and data: the source policy and overlay, the feed
 * credentials it reads, and the credential keys the pinned catalog requires.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CatalogPinSet,
  type CatalogRuntimeInputs,
  catalogRuntimeInputsSchema,
  pinnedAtlasCommit,
  pinnedTransitousCommit,
} from "@openmapx/core/catalog-pins";
import {
  catalogCompilerSettings,
  catalogReviewInputDigests,
  inspectPinnedFeedCredentialKeys,
  TRANSITOUS_CATALOG_DIR,
} from "@openmapx/transitous-core";
import { parseFeedCredentialMapJson } from "@openmapx/transitous-core/feed-credentials";
import { execa } from "execa";
import { readFeedOverlay } from "../transitous-feeds-overlay.js";
import { resolveTransitOverlayPath, resolveTransitousApiKeysPath } from "./internal.js";
import type { MotisOperationsPolicy } from "./operations-profile.js";

/** Stable revision for a catalog with no credential file. */
const TRANSIT_CREDENTIALS_ABSENT_REVISION =
  "7f1e896e62b3c13fa40bcc4df28f107dab28409a292d5796d1bc91388af92c07";

function readConsumedTransitCredentials() {
  const path = resolveTransitousApiKeysPath();
  if (
    !process.env.TRANSITOUS_API_KEYS_PATH &&
    !process.env.TRANSITOUS_API_KEYS_FILE &&
    !existsSync(path)
  )
    return { revision: TRANSIT_CREDENTIALS_ABSENT_REVISION, configuredKeys: [] as string[] };
  const bytes = readFileSync(path);
  const values = parseFeedCredentialMapJson(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  return {
    revision: createHash("sha256")
      .update("openmapx-consumed-transit-credentials-v1\0")
      .update(bytes)
      .digest("hex"),
    configuredKeys: Object.keys(values)
      .filter((key) => values[key] !== "")
      .sort(),
  };
}

/** The credential keys the pinned catalog requires for `countries` and the overlay's patches. */
function requiredTransitCredentialKeys(options: {
  dataDir: string;
  pins: CatalogPinSet;
  scope?: Parameters<typeof inspectPinnedFeedCredentialKeys>[0]["scope"];
  signal?: AbortSignal;
}): Promise<string[]> {
  return inspectPinnedFeedCredentialKeys({
    catalogDir: join(options.dataDir, TRANSITOUS_CATALOG_DIR),
    transitousCommit: pinnedTransitousCommit(options.pins.transitous),
    atlasCommit: pinnedAtlasCommit(options.pins.transitous),
    scope: options.scope,
    git: async (args, cwd) =>
      (
        await execa("git", ["-C", cwd, ...args], {
          cancelSignal: options.signal,
          timeout: 30000,
          maxBuffer: 5 * 1024 * 1024,
        })
      ).stdout,
  });
}

/** The inputs a validation of `pins` consumes now, for the instance's whole transit scope. */
export async function inspectCatalogRuntimeInputs(options: {
  dataDir: string;
  policy: MotisOperationsPolicy;
  pins: CatalogPinSet;
  signal?: AbortSignal;
}): Promise<CatalogRuntimeInputs> {
  const overlay = readFeedOverlay(resolveTransitOverlayPath(options.dataDir));
  const credentials = readConsumedTransitCredentials();
  const requiredKeys = await requiredTransitCredentialKeys({
    dataDir: options.dataDir,
    pins: options.pins,
    scope: { countries: options.policy.countries, patches: overlay?.patches ?? [] },
    signal: options.signal,
  });
  return catalogRuntimeInputsSchema.parse({
    credentialsRevision: credentials.revision,
    ...catalogReviewInputDigests(options.policy, overlay, catalogCompilerSettings(process.env)),
    requiredKeys,
    configuredKeys: credentials.configuredKeys,
  });
}
