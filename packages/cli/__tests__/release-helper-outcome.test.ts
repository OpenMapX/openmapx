import type { services as coreServices } from "@openmapx/core/server";
import { expect, it } from "vitest";
import { failureOutcome } from "../src/release-helper/outcome";

const head = { tag: "0001_next", when: 1_800_000_000_000 };
const behind: coreServices.DatabaseFingerprint = {
  newestMigrationAt: 1_794_700_000_000,
  extensionMigrations: { count: 2, newestAppliedAt: 1_794_700_100_000 },
};
const atHead: coreServices.DatabaseFingerprint = { ...behind, newestMigrationAt: head.when };

function build(input: { changed?: boolean; unreadable?: boolean; replacedAny: boolean }) {
  return {
    before: behind,
    after: input.unreadable ? null : input.changed ? atHead : { ...behind },
    replacedAny: input.replacedAny,
    candidateHead: head,
  };
}

it.each([
  [{ changed: false, replacedAny: false }, "contained"],
  [{ changed: false, replacedAny: true }, "rolled_back"],
  [{ changed: true, replacedAny: true }, "partial"],
  [{ changed: true, replacedAny: false }, "partial"],
  [{ unreadable: true, replacedAny: true }, "unknown"],
  [{ unreadable: true, replacedAny: false }, "unknown"],
] as const)("%o → %s", (input, expected) => {
  expect(failureOutcome(build(input))).toBe(expected);
});

it("counts an integration migration of the new release as a change", () => {
  expect(
    failureOutcome({
      ...build({ replacedAny: true }),
      after: { ...behind, extensionMigrations: { count: 3, newestAppliedAt: 1_794_800_000_000 } },
    }),
  ).toBe("partial");
});

it("is unknown when the newest migration matches neither head", () => {
  expect(
    failureOutcome({
      ...build({ replacedAny: false }),
      after: { ...behind, newestMigrationAt: head.when + 1 },
    }),
  ).toBe("unknown");
});
