import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "../product-release.fixtures";
import { planProductRelease, sha256 } from "../product-release-plan.mjs";
import { BASELINE_TAGS, MIGRATIONS, RELEASED_MIGRATIONS } from "../released-migrations.mjs";

// The local port supplies publication history only to the pure planner.
// No selector, environment setting or release workflow can opt into this fixture.
export function privateCandidate(
  read = (file: string) => readFileSync(join(import.meta.dirname, "../..", file), "utf8"),
) {
  const input = fixture();
  // After beta.1 ships the working tree describes a newer producer. Keep
  // checking the original SQL and lock prefix, independent of later appends.
  const current = JSON.parse(read("scripts/product-release.json"));
  if (current.version === input.configuration.version) input.configuration = current;
  input.notes = read(input.configuration.notesPath);
  input.migrations.lock = JSON.parse(read(RELEASED_MIGRATIONS));
  input.migrations.journal = JSON.parse(read(`${MIGRATIONS}/meta/_journal.json`));
  input.migrations.lock.migrations.splice(BASELINE_TAGS.length);
  input.migrations.journal.entries.splice(BASELINE_TAGS.length);
  const { entries } = input.migrations.journal;
  const head = entries.at(-1);
  if (!head) throw Error("Expected candidate migrations");
  input.migrations.sql = Object.fromEntries(
    entries.map(({ tag }) => [tag, read(`${MIGRATIONS}/${tag}.sql`)]),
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
    const version = `2027.1.0-beta.${n}`;
    input.configuration = {
      ...input.configuration,
      version,
      notesPath: `docs/docs/releases/${version}.md`,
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
