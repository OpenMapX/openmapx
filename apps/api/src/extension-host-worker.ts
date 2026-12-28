import { join } from "node:path";
import { extensionSql, integrationSql, sql } from "./db";
import { redis } from "./redis";
import { controlRedis } from "./redis-control";
import { runHostExtensionCommand } from "./services/extension-host-command";

export async function run() {
  try {
    return await runHostExtensionCommand(
      process.stdin,
      join(import.meta.dirname, "db", "migrations"),
    );
  } finally {
    redis?.disconnect();
    controlRedis?.disconnect();
    await Promise.allSettled(
      [sql, integrationSql, extensionSql].map((client) => client.end({ timeout: 1 })),
    );
  }
}
