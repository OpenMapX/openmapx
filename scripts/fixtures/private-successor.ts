import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "../product-release.fixtures";
import { planProductRelease, sha256 } from "../product-release-plan.mjs";

// The local port supplies publication history only to the pure planner.
// No selector, environment setting or release workflow can opt into this fixture.
export function privateCandidate() {
  const input = fixture();
  const root = join(import.meta.dirname, "../..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const migrations = "apps/api/src/db/migrations";
  input.configuration = JSON.parse(read("scripts/product-release.json"));
  input.notes = read(input.configuration.notesPath);
  input.migrations.lock = JSON.parse(read(migrations + "/released-migrations.json"));
  input.migrations.journal = JSON.parse(read(migrations + "/meta/_journal.json"));
  const { entries } = input.migrations.journal;
  const head = entries.at(-1);
  if (!head) throw Error("Expected candidate migrations");
  input.migrations.sql = Object.fromEntries(
    entries.map(({ tag }) => [tag, read(migrations + "/" + tag + ".sql")]),
  );
  input.producerManifest.databaseMigrationHead = { tag: head.tag, when: head.when };
  return input;
}

export function privateHistory() {
  const input = privateCandidate();
  const first = planProductRelease(input).manifest;
  input.published.push(first);
  const entry = {
    tag: "0002_rehearsal",
    when: input.producerManifest.databaseMigrationHead.when + 1,
  };
  const sql = 'CREATE TABLE "private_upgrade_marker" ("id" integer PRIMARY KEY);';
  input.migrations.sql[entry.tag] = sql;
  input.migrations.journal.entries.push(entry);
  input.migrations.lock.migrations.push({ ...entry, sha256: sha256(sql) });
  input.producerManifest.databaseMigrationHead = entry;
  // The test producer advances for each version, identically for both third-release choices.
  const next = (n: number, origins: string[]) => {
    const version = "2027.1.0-beta." + n;
    input.configuration = {
      ...input.configuration,
      version,
      notesPath: "docs/docs/releases/" + version + ".md",
      upgradeOrigins: origins,
    };
    input.producerManifest.sourceSequence = 4210 + n;
    return planProductRelease(input).manifest;
  };
  const second = next(2, [first.product.version]);
  input.published.push(second);
  const third = next(3, [second.product.version]);
  const direct = next(3, [first.product.version, second.product.version]);
  return { first, second, third, direct };
}
