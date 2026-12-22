/** TileServer's dataset listing contains TileJSON entries. Only the alias
 * and the generation opened from the same immutable name qualify. */
export function regionalDataset(value: unknown) {
  if (!Array.isArray(value)) return;
  const names = value.flatMap((entry) => {
    if (!Array.isArray(entry?.tiles) || !entry.tiles.length || typeof entry.tiles[0] !== "string")
      return [];
    const id = /\/data\/([^/]+)\/\{z\}\/\{x\}\/\{y\}/.exec(entry.tiles[0])?.[1];
    return id ? [id] : [];
  });
  const ids = names.filter((name) => name.startsWith("omx_"));
  if (!names.includes("openmapx") || ids.length !== 1) return;
  const match =
    /^omx_([a-f0-9]{64})_([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(
      ids[0] ?? "",
    );
  if (match?.[1] && match[2]) return { artifactDigest: match[1], generation: match[2] };
  return undefined;
}
