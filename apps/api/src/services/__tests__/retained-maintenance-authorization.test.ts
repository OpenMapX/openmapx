import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { publicAdminJobPayload } from "../admin-job-failure";
import type { JobContext } from "../job-runner";
import { assertRetainedMaintenanceJob } from "../retained-maintenance-authorization";

const body = { reason: "render" };
function context(
  request: unknown = {
    actorId: "admin-a",
    key: "retained-maintenance-source-key-001",
    digest: "b".repeat(64),
  },
) {
  return {
    jobId: randomUUID(),
    jobType: "compose.render",
    payload: { ...body, _maintenanceRequest: request },
    signal: new AbortController().signal,
  } as unknown as JobContext;
}
it("admits a queued maintenance request", () => {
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
  expect(publicAdminJobPayload(context().payload)).toEqual(body);
});
