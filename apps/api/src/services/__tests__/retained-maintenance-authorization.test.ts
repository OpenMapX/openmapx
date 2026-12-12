import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { publicAdminJobPayload } from "../admin-job-failure";
import type { JobContext } from "../job-runner";
import {
  assertRetainedMaintenanceJob,
  retainedMaintenanceJob,
} from "../retained-maintenance-authorization";

const body = { serviceIds: ["motis"] };
function context(
  request: unknown = {
    actorId: "admin-a",
    key: "retained-maintenance-source-key-001",
    digest: "b".repeat(64),
  },
) {
  return {
    jobId: randomUUID(),
    jobType: "service.image.pull",
    payload: { ...body, _maintenanceRequest: request },
    signal: new AbortController().signal,
  } as unknown as JobContext;
}
it("authorizes a retained image staging request", () => {
  expect(() => assertRetainedMaintenanceJob(context())).not.toThrow();
});
it.each([
  ["no request record", null],
  ["a malformed key", { actorId: "admin-a", key: "short", digest: "b".repeat(64) }],
  [
    "a malformed digest",
    { actorId: "admin-a", key: "retained-maintenance-source-key-001", digest: "x" },
  ],
])("refuses a job with %s before any operation", (_name, request) => {
  expect(() => assertRetainedMaintenanceJob(context(request))).toThrow();
});
it("omits the maintenance request record from public Activity payloads", () => {
  expect(publicAdminJobPayload("service.image.pull", context().payload)).toEqual(body);
});

it("does not replay a release pin clear as a retained job", () => {
  expect(retainedMaintenanceJob({ type: "release.clear", payload: context().payload })).toBe(false);
});
