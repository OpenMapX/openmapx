import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestSpecification, Vitest } from "vitest/node";
import timings from "./node-test-timings.json" with { type: "json" };
import { TimedTestSequencer } from "./timed-test-sequencer.ts";

const root = resolve(import.meta.dirname, "..");
const slow = Object.keys(timings);
const quick = Array.from({ length: 900 }, (_, n) => `packages/example/${n}.test.ts`);
const files = [...slow, ...quick].map(
  (path) => ({ moduleId: resolve(root, path) }) as TestSpecification,
);

async function parts(count: number) {
  return await Promise.all(
    Array.from({ length: count }, (_, n) =>
      new TimedTestSequencer({
        config: { root, shard: { index: n + 1, count } },
      } as Vitest).shard(files),
    ),
  );
}

describe("test shards", () => {
  it("run every file in exactly one part", async () => {
    const selected = (await parts(4)).flat();

    expect(selected).toHaveLength(files.length);
    expect(new Set(selected)).toEqual(new Set(files));
  });

  it("take about equally long", async () => {
    const recorded = new Map<string, number>(
      Object.entries(timings).map(([path, seconds]) => [resolve(root, path), seconds]),
    );
    const seconds = (await parts(4)).map((part) =>
      part.reduce((sum, file) => sum + (recorded.get(file.moduleId) ?? 1), 0),
    );

    expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThanOrEqual(1);
  });

  it("have recorded times for existing files only", () => {
    expect(slow.filter((path) => !existsSync(resolve(root, path)))).toEqual([]);
  });
});
