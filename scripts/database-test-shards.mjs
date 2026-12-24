// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Uncached CI partition receipts.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * @typedef {{ group: string, part: number, total: number }} DatabaseShard
 * @typedef {DatabaseShard & { source: string, all: string[], selected: string[] }} ShardReceipt
 */

/** Groups that run only from their own scheduled workflow, never in a pull
 * request, the merge queue or `pnpm test:database` without a group. */
export const nightlyDatabaseGroups = ["crash-points-nightly"];

/** @type {DatabaseShard[]} */
export const databaseMatrix = JSON.parse(
  readFileSync(new URL("./database-test-shards.json", import.meta.url)),
);
for (const { group } of databaseMatrix)
  if (nightlyDatabaseGroups.includes(group))
    throw new Error(`${group} runs only on its schedule, never in the database matrix`);

/** The shards a nightly group's own workflow runs, never part of the required
 * matrix or its receipt verification.
 * @type {DatabaseShard[]} */
export const nightlyDatabaseShards = [1, 2].map((part) => ({
  group: "crash-points-nightly",
  part,
  total: 2,
}));
const timings = JSON.parse(readFileSync(new URL("./database-test-timings.json", import.meta.url)));
const lexical = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const unique = (items) =>
  Array.isArray(items) &&
  items.length > 0 &&
  items.every((item) => typeof item === "string" && item.length > 0) &&
  new Set(items).size === items.length;

/**
 * Longest-first packing affects placement only, never which tests are required.
 * @param {string[]} names
 * @param {number} total
 * @param {Record<string, number>} [weights] Seconds per scenario name.
 * @param {number} [fallback] Seconds for a name without a recorded weight.
 * @returns {string[][]}
 */
export function partitionScenarios(names, total, weights = timings, fallback = 30) {
  if (!unique(names) || !Number.isInteger(total) || total < 1 || total > names.length)
    throw new Error("Invalid or duplicate database file inventory");
  const duration = (name) => weights[name] ?? fallback;
  const buckets = Array.from({ length: total }, () => ({ seconds: 0, names: [] }));
  for (const name of [...names].sort((a, b) => duration(b) - duration(a) || lexical(a, b))) {
    const bucket = buckets.reduce((best, current) =>
      current.seconds < best.seconds ? current : best,
    );
    bucket.names.push(name);
    bucket.seconds += duration(name);
  }
  return buckets.map((bucket) => bucket.names.sort(lexical));
}

/**
 * @param {ShardReceipt[]} receipts
 * @param {DatabaseShard[]} matrix
 * @param {string} source
 */
export function verifyShardReceipts(receipts, matrix, source) {
  if (receipts.length !== matrix.length) throw new Error("Missing database shard receipt");
  for (const { group, part, total } of matrix) {
    const matches = receipts.filter(
      (receipt) => receipt.group === group && receipt.part === part && receipt.total === total,
    );
    if (
      matches.length !== 1 ||
      matches[0].source !== source ||
      !unique(matches[0].all) ||
      !unique(matches[0].selected)
    )
      throw new Error(`Invalid database shard receipt: ${group} ${part}/${total}`);
  }
  for (const group of new Set(matrix.map((entry) => entry.group))) {
    const rows = receipts.filter((receipt) => receipt.group === group);
    const all = [...rows[0].all].sort(lexical);
    if (rows.some((row) => JSON.stringify([...row.all].sort(lexical)) !== JSON.stringify(all)))
      throw new Error(`Database inventory differs between ${group} runners`);
    const selected = rows.flatMap((row) => row.selected).sort(lexical);
    if (JSON.stringify(selected) !== JSON.stringify(all))
      throw new Error(`Lost or duplicated scenarios in ${group}`);
  }
}

export function selectFilePartition({ filters, part, total, collect, cwd = process.cwd() }) {
  const list = (paths) =>
    collect(["list", ...paths, "--project", "node", "--maxWorkers=1", "--filesOnly", "--json"])
      .map((row) => relative(cwd, typeof row === "string" ? row : row.file))
      .sort(lexical);
  const all = list(filters);
  const selected = partitionScenarios(all, total)[part - 1];
  if (!selected || JSON.stringify(list(selected)) !== JSON.stringify(selected))
    throw new Error("Vitest file selection differs from the partition");
  return { all, selected };
}

/** Collect first; verify the actual filtered collection before executing cases. */
export function shardDatabaseCommand({
  group,
  shard,
  command,
  collect,
  cwd = process.cwd(),
  source = process.env.GITHUB_SHA ?? "local",
  receiptPath,
}) {
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(shard ?? "");
  if (!match) throw new Error("Database shard must be <part>/<total>");
  const [part, total] = match.slice(1).map(Number);
  if (
    ![...databaseMatrix, ...nightlyDatabaseShards].some(
      (entry) => entry.group === group && entry.part === part && entry.total === total,
    )
  )
    throw new Error(`Unconfigured database shard: ${group} ${shard}`);
  const filters = command.args.slice(command.args.indexOf("--bail=1") + 1);
  const { all, selected } = selectFilePartition({ filters, part, total, collect, cwd });
  const args = [...command.args.slice(0, command.args.indexOf("--bail=1") + 1), ...selected];
  const receipt = {
    group,
    part,
    total,
    source,
    all,
    selected,
    digest: createHash("sha256")
      .update(JSON.stringify([...all].sort(lexical)))
      .digest("hex"),
  };
  if (receiptPath) writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
  console.log(
    `${group} ${shard}: ${selected.length}/${all.length} files; inventory ${receipt.digest}`,
  );
  return { ...command, args, receipt };
}

if (import.meta.main) {
  try {
    if (!["verify", "verify-linux"].includes(process.argv[2]) || !process.argv[3])
      throw new Error("Usage: database-test-shards.mjs verify <receipt-directory>");
    const directory = process.argv[3];
    const receipts = readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")));
    // A pull request may leave whole groups to the merge queue. The aggregate
    // gate separately rejects a plan that defers anything it may not.
    const deferred = JSON.parse(process.env.CI_PLAN ?? "{}").deferredDatabaseGroups ?? [];
    if (!Array.isArray(deferred)) throw new Error("Invalid deferred database groups");
    verifyShardReceipts(
      receipts,
      process.argv[2] === "verify-linux"
        ? [1, 2].map((part) => ({ group: "linux-user", part, total: 2 }))
        : databaseMatrix.filter((entry) => !deferred.includes(entry.group)),
      process.env.GITHUB_SHA,
    );
    console.log(
      deferred.length
        ? `Complete union for every required shard; left to the merge queue: ${deferred.join(", ")}.`
        : "Complete database scenario/file union: every shard present, no loss or duplication.",
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
