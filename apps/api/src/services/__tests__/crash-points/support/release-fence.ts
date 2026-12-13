import { isDeepStrictEqual } from "node:util";
import { dataConfigurationFencePrepareSchema } from "@openmapx/core/data-manager-contracts";
import postgres from "postgres";
import {
  prepareFenceSql,
  readFenceSql,
  settleFenceSql,
} from "../../../../../../../packages/cli/src/lib/host-release-fence-sql";

const options = [
  "-X",
  "-q",
  "-w",
  "-U",
  "postgres",
  "-d",
  "openmapx",
  "-v",
  "ON_ERROR_STOP=1",
  "-v",
  "VERBOSITY=terse",
  "-v",
  "SHOW_CONTEXT=never",
  "-At",
];

/** Accept only a whole, fixed CLI transaction. Rebuild every statement from
 * validated data and execute the rebuilt statements, never the incoming SQL.
 * All other psql commands keep their read-only or simulated behaviour. */
export function releaseFenceCommand(
  args: readonly string[],
): { statements: string[]; readOnly: boolean } | null {
  if (!isDeepStrictEqual(args.slice(0, options.length), options)) return null;
  const statements: string[] = [];
  for (let i = options.length; i < args.length; i += 2) {
    const statement = args[i + 1];
    if (args[i] !== "-c" || !statement) return null;
    statements.push(statement);
  }
  const exact = (rebuilt: string[], readOnly = false) =>
    isDeepStrictEqual(statements, rebuilt) ? { statements: rebuilt, readOnly } : null;
  const readId = /f\.maintenance_id='([a-f0-9-]{36})'::uuid/.exec(statements.at(-2) ?? "")?.[1];
  if (readId) return exact(readFenceSql(readId), true);
  const write = statements.find((s) => s.startsWith("INSERT INTO ") || s.startsWith("UPDATE "));
  if (!write) return null;
  const payload = /decode\('([A-Za-z0-9+/=]+)','base64'\)/.exec(write)?.[1];
  if (!payload) return null;
  try {
    const input = dataConfigurationFencePrepareSchema.parse(
      JSON.parse(Buffer.from(payload, "base64").toString("utf8")),
    );
    if (
      input.ownerPrepare.executor !== "host-cli" ||
      input.ownerPrepare.principal !== "host-cli" ||
      input.maintenanceId !== input.candidateId
    )
      return null;
    const expiry = /clock_timestamp\(\)<to_timestamp\(([0-9]+)\//.exec(write)?.[1];
    if (expiry) return exact(prepareFenceSql(input, Number(expiry)));
    const outcome = /outcome='([a-z]+)'/.exec(write)?.[1];
    if (outcome === "applied" || outcome === "contained" || outcome === "unused")
      return exact(settleFenceSql(input, outcome));
  } catch {
    return null;
  }
  return null;
}

/** Like one psql with repeated -c, including the read after COMMIT.
 * End this private session on any failure, rolling back any open transaction. */
export async function runReleaseFence(databaseUrl: string, statements: string[]): Promise<string> {
  const database = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    const session = await database.reserve();
    try {
      const output: string[] = [];
      for (const statement of statements) {
        const rows = await session.unsafe(statement).values();
        for (const row of rows) output.push(row.join("|"));
      }
      return output.join("\n");
    } finally {
      session.release();
    }
  } finally {
    await database.end({ timeout: 2 });
  }
}
