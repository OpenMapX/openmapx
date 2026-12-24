import { relative, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { partitionScenarios } from "./database-test-shards.mjs";
import timings from "./node-test-timings.json" with { type: "json" };

/** What loading and running a test file without a recorded time costs, in seconds. */
const UNRECORDED_SECONDS = 1;

/**
 * Splits `--shard` parts by how long the files take. Vitest gives every part
 * the same number of files, which leaves the slowest ones together by chance.
 */
export class TimedTestSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const path = (file: TestSpecification) => relative(root, file.moduleId).split(sep).join("/");
    const parts = partitionScenarios(
      [...new Set(files.map(path))],
      shard.count,
      timings,
      UNRECORDED_SECONDS,
    );
    const selected = new Set(parts[shard.index - 1]);
    return files.filter((file) => selected.has(path(file)));
  }
}
