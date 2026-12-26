import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { databaseMatrix, type ShardReceipt, verifyShardReceipts } from "./database-test-shards.mjs";

const root = resolve(import.meta.dirname, "..");
describe("actual database launcher scenario partitions", () => {
  it("executes every parameter-expanded case exactly once across the configured crash-point runners", () => {
    const temp = mkdtempSync(join(tmpdir(), "openmapx-shard-contract-"));
    try {
      mkdirSync(join(temp, "scripts"));
      mkdirSync(join(temp, "node_modules"));
      symlinkSync(resolve(root, "node_modules/vitest"), join(temp, "node_modules/vitest"), "dir");
      for (const name of [
        "test-database.mjs",
        "database-test-shards.mjs",
        "database-test-shards.json",
        "database-test-timings.json",
      ])
        copyFileSync(resolve(root, "scripts", name), join(temp, "scripts", name));
      const matrix = databaseMatrix.filter(({ group }) => group === "crash-points");
      const files = matrix.map(({ part }) => `cases${part}.test.mjs`);
      writeFileSync(
        join(temp, "scripts/database-test-groups.json"),
        JSON.stringify({ "crash-points": files }),
      );
      writeFileSync(
        join(temp, "vitest.config.mjs"),
        `export default {test:{projects:[{test:{name:'node',include:['*.test.mjs']}}]}};`,
      );
      const cases: string[] = [];
      for (const file of files) {
        const names = [`case (${file})`, `regex [${file}] a|b > delimiter`];
        cases.push(...names);
        writeFileSync(
          join(temp, file),
          `import {it} from 'vitest';import {appendFileSync} from 'node:fs';
        it.each(${JSON.stringify(names)})('scenario %s',(name)=>{
          appendFileSync('executions.jsonl',JSON.stringify(name)+'\\n');
        });`,
        );
      }
      const receipts: ShardReceipt[] = [];
      for (const { part, total } of matrix) {
        const receipt = join(temp, `receipt-${part}.json`);
        const result = spawnSync(
          process.execPath,
          [join(temp, "scripts/test-database.mjs"), "crash-points", `${part}/${total}`],
          {
            cwd: temp,
            env: {
              ...process.env,
              DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
              GITHUB_SHA: "a".repeat(40),
              OPENMAPX_TEST_SHARD_RECEIPT: receipt,
            },
            encoding: "utf8",
            timeout: 20000,
          },
        );
        expect(result.status, result.stdout + result.stderr).toBe(0);
        receipts.push(JSON.parse(readFileSync(receipt, "utf8")));
      }
      expect(
        readFileSync(join(temp, "executions.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .sort(),
      ).toEqual([...cases].sort());
      expect(() => verifyShardReceipts(receipts, matrix, "a".repeat(40))).not.toThrow();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 90000);
});
