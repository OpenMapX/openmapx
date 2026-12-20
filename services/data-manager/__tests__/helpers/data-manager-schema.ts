import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type postgres from "postgres";

export async function installDataManagerSchema(sql: postgres.Sql): Promise<void> {
  // Only the baseline's data_manager statements: the disposable schema has no
  // API tables, and the custom migration's grants name roles it lacks.
  const statements = readFileSync(
    resolve(import.meta.dirname, "../../../../apps/api/src/db/migrations/0000_baseline.sql"),
    "utf8",
  )
    .split("--> statement-breakpoint")
    .filter((statement) => statement.includes('"data_manager"'));
  await sql.unsafe(statements.join("\n"));
}
