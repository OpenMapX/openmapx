import { describe, expect, it } from "vitest";
import { partitionScenarios, verifyShardReceipts } from "./database-test-shards.mjs";
import { nth } from "./fixtures/nth.ts";

describe("complete database file partitions", () => {
  it("assigns every expanded scenario exactly once without splitting lifecycle sequences", () => {
    const names = [
      "twelve minute sequence",
      "six minute retry",
      ...Array.from({ length: 80 }, (_, n) => `case ${n}`),
    ];
    const partitions = partitionScenarios(names, 4, {
      "twelve minute sequence": 738,
      "six minute retry": 375,
    });
    expect(partitions.flat().sort()).toEqual([...names].sort());
    const [first, second] = [nth(names, 0), nth(names, 1)];
    expect(partitions.filter((part) => part.includes(first))).toHaveLength(1);
    expect(partitions.findIndex((part) => part.includes(first))).not.toBe(
      partitions.findIndex((part) => part.includes(second)),
    );
    expect(
      partitionScenarios([...names].reverse(), 4, {
        "twelve minute sequence": 738,
        "six minute retry": 375,
      }),
    ).toEqual(partitions);
  });
  it("refuses empty, duplicate or incomplete scenario inventories", () => {
    expect(() => partitionScenarios([], 4)).toThrow();
    expect(() => partitionScenarios(["same", "same"], 2)).toThrow();
    expect(() => partitionScenarios(["one"], 2)).toThrow();
  });
  it("rejects missing, overlapping, changed-source and mismatched shard receipts", () => {
    const receipts = [1, 2].map((part) => ({
      group: "example",
      part,
      total: 2,
      source: "a".repeat(40),
      all: ["first", "second"],
      selected: [part === 1 ? "first" : "second"],
    }));
    const matrix = [
      { group: "example", part: 1, total: 2 },
      { group: "example", part: 2, total: 2 },
    ];
    expect(() => verifyShardReceipts(receipts, matrix, "a".repeat(40))).not.toThrow();
    expect(() => verifyShardReceipts(receipts.slice(0, 1), matrix, "a".repeat(40))).toThrow();
    expect(() =>
      verifyShardReceipts(
        [nth(receipts, 0), { ...nth(receipts, 1), selected: ["first"] }],
        matrix,
        "a".repeat(40),
      ),
    ).toThrow();
    expect(() => verifyShardReceipts(receipts, matrix, "b".repeat(40))).toThrow();
    expect(() =>
      verifyShardReceipts(
        [nth(receipts, 0), { ...nth(receipts, 1), all: ["first", "second", "lost"] }],
        matrix,
        "a".repeat(40),
      ),
    ).toThrow();
  });
});
