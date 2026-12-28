import { aggregateCacheNamespaces, resolveCachePattern } from "@openmapx/core/cache-namespaces";
import type { Command } from "commander";
import { dockerCompose } from "../lib/docker";
import { log, table } from "../lib/output";

/**
 * Signs in as the service's health check does, with the password file mounted
 * in its container, so the password never reaches the host. `-e` reports a
 * refused command in the exit code, which is 0 without it.
 */
const REDIS_CLI = `
if [ -s /run/secrets/redis-password ]; then
  REDISCLI_AUTH="$(cat /run/secrets/redis-password)"
  export REDISCLI_AUTH
fi
exec redis-cli -e "$@"`;

/** Run `redis-cli` inside the compose `redis` service. */
async function redisCli(args: string[]) {
  return dockerCompose(["exec", "-T", "redis", "sh", "-ec", REDIS_CLI, "sh", ...args]);
}

/**
 * The matching keys in the quoted form of `redis-cli --no-raw`, which escapes a
 * line break inside a key. `--quoted-input` takes the same form back.
 */
async function scanQuotedKeys(pattern: string): Promise<string[] | null> {
  const result = await redisCli(["--no-raw", "--scan", "--pattern", pattern]);
  if (result.exitCode !== 0) {
    log.err(result.stderr.trim() || "could not reach the redis service (is the stack running?)");
    return null;
  }
  return result.stdout.split("\n").filter((line) => line.length > 0);
}

export function registerCacheCommands(program: Command): void {
  const cache = program.command("cache").description("Inspect and clear the Redis cache");

  cache
    .command("list")
    .description("List cache key namespaces and their counts")
    .action(async () => {
      const keys = await scanQuotedKeys("*");
      if (keys === null) process.exit(1);
      if (keys.length === 0) {
        log.info("Cache is empty.");
        return;
      }
      const rows = aggregateCacheNamespaces(keys.map((key) => key.slice(1, -1))).map((r) => ({
        namespace: r.namespace,
        count: String(r.count),
      }));
      console.log(
        table(
          [
            { key: "namespace", header: "Namespace" },
            { key: "count", header: "Keys" },
          ],
          rows,
        ),
      );
      log.dim(`${keys.length} keys total`);
    });

  cache
    .command("clear [target]")
    .description(
      "Delete cached keys. target = a namespace (e.g. `geocoding`) or a key glob " +
        "(e.g. `int:geocoding:*`). Omit target and pass --all to flush everything.",
    )
    .option("--all", "Flush the entire cache database (FLUSHDB)")
    .option("--dry-run", "Report how many keys match without deleting them")
    .action(async (target: string | undefined, opts: { all?: boolean; dryRun?: boolean }) => {
      if (!target && !opts.all) {
        log.err("Specify a namespace or glob (e.g. `cache clear geocoding`), or pass --all.");
        process.exit(1);
      }
      if (target && opts.all) {
        log.err("Pass either a target or --all, not both.");
        process.exit(1);
      }

      if (opts.all) {
        const keys = await scanQuotedKeys("*");
        if (keys === null) process.exit(1);
        if (opts.dryRun) {
          log.info(`Would flush the entire cache: ${keys.length} keys.`);
          return;
        }
        const result = await redisCli(["FLUSHDB"]);
        if (result.exitCode !== 0) {
          log.err(result.stderr.trim() || "FLUSHDB failed");
          process.exit(1);
        }
        log.ok(`Flushed the entire cache (${keys.length} keys).`);
        return;
      }

      const pattern = resolveCachePattern(target as string);
      const keys = await scanQuotedKeys(pattern);
      if (keys === null) process.exit(1);
      if (keys.length === 0) {
        log.info(`No cache keys match "${pattern}".`);
        return;
      }
      if (opts.dryRun) {
        log.info(
          `Would delete ${keys.length} key${keys.length === 1 ? "" : "s"} matching "${pattern}".`,
        );
        return;
      }
      // Delete in batches to keep argv lengths sane on large key sets.
      let deleted = 0;
      for (let i = 0; i < keys.length; i += 500) {
        const batch = keys.slice(i, i + 500);
        const result = await redisCli(["--quoted-input", "del", ...batch]);
        if (result.exitCode !== 0) {
          log.err(result.stderr.trim() || "DEL failed");
          process.exit(1);
        }
        deleted += Number.parseInt(result.stdout.trim(), 10) || 0;
      }
      log.ok(`Deleted ${deleted} key${deleted === 1 ? "" : "s"} matching "${pattern}".`);
    });
}
