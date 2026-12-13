import { join } from "node:path";
import { extensionSql, integrationSql, sql } from "./db";
import { runHostExtensionCommand } from "./services/extension-host-command";

export async function run() {
  const result = await runHostExtensionCommand(
    process.stdin,
    join(import.meta.dirname, "db", "migrations"),
  );
  await Promise.allSettled(
    [sql, integrationSql, extensionSql].map((client) => client.end({ timeout: 1 })),
  );
  return result;
}
