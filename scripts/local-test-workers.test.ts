import { expect, it } from "vitest";
import { localTestWorkers } from "./local-test-workers";

it("leaves one core on an idle machine and gives way as others use it", () => {
  const workers = [0, 5, 10, 20, 40, 66].map((load) => localTestWorkers(10, load));
  expect(workers).toEqual([9, 7, 5, 3, 2, 2]);
});

it("always starts at least one worker and never more than it may use", () => {
  expect(localTestWorkers(1, 0)).toBe(1);
  expect(localTestWorkers(2, 50)).toBe(1);
  expect(localTestWorkers(4, 100)).toBe(2);
  for (const cores of [1, 2, 4, 8, 64])
    for (const load of [0, 1, cores, cores * 10]) {
      const workers = localTestWorkers(cores, load);
      expect(workers).toBeGreaterThanOrEqual(1);
      expect(workers).toBeLessThanOrEqual(Math.max(1, cores - 1));
    }
});
