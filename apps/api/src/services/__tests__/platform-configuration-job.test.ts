import { expect, it } from "vitest";
import {
  guardedSystemReleasePayloadSchema,
  platformJobMatchesPreview,
} from "../platform-configuration-job";

const release = { releaseId: "release-checked", manifestDigest: "a".repeat(64) };
const job = {
  type: "system.update",
  payload: {
    operation: "apply",
    workflow: "guarded-release",
    releaseId: release.releaseId,
    expectedDigest: release.manifestDigest,
  },
};
it("binds the queued update to its exact reviewed release", () => {
  expect(platformJobMatchesPreview(job, { release })).toBe(true);
  expect(platformJobMatchesPreview(job, {})).toBe(false);
  expect(
    platformJobMatchesPreview(job, { release: { ...release, manifestDigest: "b".repeat(64) } }),
  ).toBe(false);
  expect(platformJobMatchesPreview(job, { release: { ...release, releaseId: "another" } })).toBe(
    false,
  );
});
it("refuses legacy, extra-field and unrelated job selectors", () => {
  expect(
    platformJobMatchesPreview(
      { ...job, payload: { ...job.payload, workflow: undefined } },
      { release },
    ),
  ).toBe(false);
  expect(
    platformJobMatchesPreview(
      { ...job, payload: { ...job.payload, image: "untrusted" } },
      { release },
    ),
  ).toBe(false);
  expect(platformJobMatchesPreview({ ...job, type: "service.apply" }, { release })).toBe(false);
});
// A later release resumes this release's update jobs, so it must keep accepting
// every payload this release queues.
it("keeps accepting an update job carrying the largest preflight log", () => {
  const preflightLog = Array.from({ length: 8 }, () => "x".repeat(512));
  expect(guardedSystemReleasePayloadSchema.parse({ ...job.payload, preflightLog })).toEqual({
    ...job.payload,
    preflightLog,
  });
  expect(
    platformJobMatchesPreview({ ...job, payload: { ...job.payload, preflightLog } }, { release }),
  ).toBe(true);
});
it("preserves the existing platform job path", () => {
  expect(platformJobMatchesPreview({ type: "platform.apply", payload: {} }, {})).toBe(true);
});
