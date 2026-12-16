import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export async function boundedJson(path: string): Promise<Record<string, unknown>> {
  if ((await stat(path)).size > 16_384)
    throw new Error("Traffic generation metadata exceeds limit");
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid traffic generation metadata");
  return value as Record<string, unknown>;
}
async function refuseDuringMaintenance(directory: string): Promise<void> {
  try {
    await stat(join(directory, ".traffic-maintenance.json"));
    throw new Error("Traffic graph maintenance is in progress");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * The generation of the graph tiles themselves, as the last maintenance
 * recorded it: it changes whenever a tile's bytes do and survives an engine
 * restart. Throws during maintenance or without a consistent record.
 */
export async function readGraphGeneration(directory: string): Promise<string> {
  await refuseDuringMaintenance(directory);
  const generation = await boundedJson(join(directory, "traffic-generations.json"));
  if (
    generation.schemaVersion !== 1 ||
    typeof generation.graphGeneration !== "string" ||
    !generation.graphGeneration ||
    generation.extractGeneration !== generation.graphGeneration ||
    generation.waysToEdgesGeneration !== generation.graphGeneration
  )
    throw new Error("Traffic generations are unavailable or inconsistent");
  return generation.graphGeneration;
}

/** Independent graph/extract/map epochs plus the actual engine process boot. */
export async function readTrafficGraphState(
  directory: string,
): Promise<{ generation: string; engineBootId: string }> {
  await refuseDuringMaintenance(directory);
  const generation = await boundedJson(join(directory, "traffic-generations.json"));
  const engine = await boundedJson(join(directory, "traffic-engine.json"));
  if (
    generation.schemaVersion !== 1 ||
    typeof generation.graphGeneration !== "string" ||
    !generation.graphGeneration ||
    generation.extractGeneration !== generation.graphGeneration ||
    generation.waysToEdgesGeneration !== generation.graphGeneration ||
    engine.schemaVersion !== 1 ||
    typeof engine.bootId !== "string" ||
    !engine.bootId
  )
    throw new Error("Traffic generations are unavailable or inconsistent");
  const epoch = createHash("sha256")
    .update(JSON.stringify([generation.graphGeneration, engine.bootId]))
    .digest("hex");
  return { generation: epoch, engineBootId: engine.bootId };
}

export async function readTrafficGraphGeneration(directory: string): Promise<string> {
  return (await readTrafficGraphState(directory)).generation;
}
