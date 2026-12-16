/**
 * The catalog pin store: `infra/docker/catalog-pins` on the host, which Data
 * Manager mounts and is the only writer of while the instance runs. Each pin
 * pair is an immutable `generations/<id>.json`; `current.json` names the
 * selected one and is replaced atomically, so a reader sees either the
 * previous or the next pair, never a mix.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AnchoredDirectory } from "../build-artifacts/filesystem";
import { canonicalJson } from "../ops/canonical-json";
import { createCatalogPinSet, parseCatalogPinSet } from "./generation";
import {
  catalogPinPointerSchema,
  decodeLegacyPin,
  gbfsPinSchema,
  MAX_CATALOG_PIN_BYTES,
  transitousPinSchema,
} from "./schemas";
import type { CatalogPinSet } from "./types";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function optionalRead(
  dir: AnchoredDirectory,
  name: string,
  max: number,
  privateMode = true,
): Buffer | null {
  try {
    return dir.read(name, max, privateMode);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/** The pin store of an instance, below its `infra/docker`. */
export function catalogPinsDirectory(infraDir: string): string {
  return join(infraDir, "catalog-pins");
}

/** Runs `run` on the opened store, or with `null` when it does not exist and `create` is unset. */
export function withCatalogPinsDirectory<T>(
  pinsDir: string,
  create: boolean,
  run: (pins: AnchoredDirectory | null) => T,
): T {
  if (create) mkdirSync(pinsDir, { recursive: true, mode: 0o700 });
  let pins: AnchoredDirectory | null = null;
  try {
    pins = new AnchoredDirectory(pinsDir, undefined, true);
  } catch (error) {
    if (!create && missing(error)) return run(null);
    throw error;
  }
  try {
    return run(pins);
  } finally {
    pins.close();
  }
}
function pointer(dir: AnchoredDirectory) {
  const bytes = optionalRead(dir, "current.json", 4096);
  return bytes ? catalogPinPointerSchema.parse(JSON.parse(bytes.toString("utf8"))) : null;
}
function selected(pins: AnchoredDirectory): CatalogPinSet | null {
  const current = pointer(pins);
  if (!current) return null;
  const generations = pins.directory("generations");
  try {
    const pair = parseCatalogPinSet(
      JSON.parse(
        generations.read(`${current.generationId}.json`, MAX_CATALOG_PIN_BYTES).toString("utf8"),
      ),
    );
    if (pair.generationId !== current.generationId)
      throw Error("Catalog pin pointer/generation mismatch");
    return pair;
  } finally {
    generations.close();
  }
}

/** The selected pin pair of the store at `pinsDir`, or null before the first selection. */
export function readCatalogPins(pinsDir: string): CatalogPinSet | null {
  return withCatalogPinsDirectory(pinsDir, false, (pins) => (pins ? selected(pins) : null));
}
export function readCatalogPinSet(rootDir: string): CatalogPinSet | null {
  return readCatalogPinSetFromInfra(join(rootDir, "infra/docker"));
}
export function readCatalogPinSetFromInfra(infraDir: string): CatalogPinSet | null {
  return readCatalogPins(catalogPinsDirectory(infraDir));
}
function writeGeneration(pins: AnchoredDirectory, pair: CatalogPinSet) {
  const generations = pins.directory("generations", true, true);
  try {
    const name = `${pair.generationId}.json`,
      existing = optionalRead(generations, name, MAX_CATALOG_PIN_BYTES);
    if (existing) {
      if (
        canonicalJson(parseCatalogPinSet(JSON.parse(existing.toString("utf8")))) !==
        canonicalJson(pair)
      )
        throw Error("Immutable catalog generation changed");
    } else generations.write(name, canonicalJson(pair), true);
  } finally {
    generations.close();
  }
}

/**
 * Selects `pins` when the store still selects `expectedGenerationId` (null:
 * nothing yet). The generation is written first and `current.json` replaced
 * last; `beforeCommit` runs between them and may refuse the change.
 */
export async function publishCatalogPinSet(options: {
  pinsDir: string;
  pins: CatalogPinSet;
  expectedGenerationId: string | null;
  beforeCommit?: () => Promise<void>;
}): Promise<{ generationId: string; commitId: string; committedAt: string }> {
  const pair = parseCatalogPinSet(options.pins);
  mkdirSync(options.pinsDir, { recursive: true, mode: 0o700 });
  const pins = new AnchoredDirectory(options.pinsDir, undefined, true);
  try {
    const check = () => {
      if ((pointer(pins)?.generationId ?? null) !== options.expectedGenerationId)
        throw Error("Catalog pin generation changed");
    };
    check();
    writeGeneration(pins, pair);
    await options.beforeCommit?.();
    check();
    const next = catalogPinPointerSchema.parse({
      version: 1,
      generationId: pair.generationId,
      commitId: randomUUID(),
      committedAt: new Date().toISOString(),
    });
    pins.write("current.json", canonicalJson(next));
    return {
      generationId: next.generationId,
      commitId: next.commitId,
      committedAt: next.committedAt,
    };
  } finally {
    pins.close();
  }
}

/** Selects `pins` once, in an empty store; an existing selection is kept and returned. */
export async function initializeCatalogPins(pinsDir: string, pins: CatalogPinSet) {
  const current = readCatalogPins(pinsDir);
  if (current) return current;
  await publishCatalogPinSet({ pinsDir, pins, expectedGenerationId: null });
  return parseCatalogPinSet(pins);
}

function checkoutPins(docker: AnchoredDirectory) {
  const transitous = optionalRead(docker, "transitous.lock.json", 256 * 1024, false),
    gbfs = optionalRead(docker, "gbfs-catalog.lock.json", 256 * 1024, false);
  if (!transitous && !gbfs) return null;
  if (!transitous || !gbfs)
    throw Error("Both legacy catalog locks are required for paired initialization");
  return createCatalogPinSet(
    decodeLegacyPin(transitous, transitousPinSchema),
    decodeLegacyPin(gbfs, gbfsPinSchema),
  );
}
/** Whether a checkout's tracked lock files are present, and valid when they are. */
export function preflightCatalogPinInitialization(rootDir: string): boolean {
  const docker = new AnchoredDirectory(join(rootDir, "infra/docker"));
  try {
    return checkoutPins(docker) !== null;
  } finally {
    docker.close();
  }
}
