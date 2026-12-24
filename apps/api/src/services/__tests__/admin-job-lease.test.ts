import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdAdminJobClaim } from "../admin-job-lease";
import { ADMIN_JOB_LEASE_MS, JobOwnershipLost, renewAdminJobClaim } from "../admin-job-state";

vi.mock("../admin-job-state", async (original) => ({
  ...(await original<typeof import("../admin-job-state")>()),
  renewAdminJobClaim: vi.fn(),
}));

const execution = { owner: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10", version: 1 };
const renew = vi.mocked(renewAdminJobClaim);
const onLost = vi.fn();
let release: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  renew.mockReset().mockResolvedValue(undefined);
  onLost.mockReset();
  release = holdAdminJobClaim("job-1", execution, onLost);
});

afterEach(() => {
  release();
  vi.useRealTimers();
});

it("renews the claim well before the lease runs out, for as long as it is held", async () => {
  await vi.advanceTimersByTimeAsync(10 * ADMIN_JOB_LEASE_MS);
  expect(renew.mock.calls.length).toBeGreaterThanOrEqual(50);
  expect(renew).toHaveBeenCalledWith("job-1", execution);
  expect(onLost).not.toHaveBeenCalled();
});

it("keeps the job through a database outage shorter than the lease", async () => {
  renew.mockRejectedValue(new Error("connection refused"));
  await vi.advanceTimersByTimeAsync(40_000);
  expect(onLost).not.toHaveBeenCalled();

  renew.mockResolvedValue(undefined);
  await vi.advanceTimersByTimeAsync(5 * ADMIN_JOB_LEASE_MS);
  expect(onLost).not.toHaveBeenCalled();
});

it("gives the job up before a lease it cannot renew runs out", async () => {
  const failure = new Error("connection refused");
  renew.mockRejectedValue(failure);
  await vi.advanceTimersByTimeAsync(ADMIN_JOB_LEASE_MS - 1);
  expect(onLost).toHaveBeenCalledExactlyOnceWith(failure);

  const attempts = renew.mock.calls.length;
  await vi.advanceTimersByTimeAsync(ADMIN_JOB_LEASE_MS);
  expect(renew).toHaveBeenCalledTimes(attempts);
});

it("gives the job up when a renewal never answers", async () => {
  renew.mockReturnValue(new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(ADMIN_JOB_LEASE_MS - 1);
  expect(onLost).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
});

it("counts the lease from when a renewal was sent, not from when it was answered", async () => {
  renew.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 30_000)));
  renew.mockRejectedValue(new Error("connection refused"));
  // Sent after 10 s, so the lease ends 70 s after the start.
  await vi.advanceTimersByTimeAsync(10_000 + ADMIN_JOB_LEASE_MS - 1);
  expect(onLost).toHaveBeenCalledTimes(1);
});

it("gives the job up at once when another owner has it", async () => {
  const lost = new JobOwnershipLost();
  renew.mockRejectedValue(lost);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onLost).toHaveBeenCalledExactlyOnceWith(lost);
});

it("reports nothing after the job was released", async () => {
  let reject: (error: Error) => void = () => {};
  renew.mockReturnValue(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  release();
  reject(new JobOwnershipLost());
  await vi.advanceTimersByTimeAsync(5 * ADMIN_JOB_LEASE_MS);
  expect(onLost).not.toHaveBeenCalled();
  expect(renew).toHaveBeenCalledTimes(1);
});
