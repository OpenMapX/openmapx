import { afterEach, expect, it, vi } from "vitest";
import {
  cliProcessOptions,
  withCliExecutionDeadline,
  withLocalDeadline,
} from "../src/lib/execution-deadline";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("keeps an earlier inherited deadline and cancels work that never settles", async () => {
  vi.useFakeTimers();
  vi.stubEnv("OPENMAPX_CONTROL_EXECUTION", undefined);
  vi.stubEnv("OPENMAPX_CONTROL_CHILD", undefined);
  vi.stubEnv("OPENMAPX_CLI_DEADLINE_AT", String(Date.now() + 200));
  let options: ReturnType<typeof cliProcessOptions> | undefined;
  const result = withCliExecutionDeadline(["check"], () =>
    withLocalDeadline(600_000, () => {
      options = cliProcessOptions();
      return new Promise<void>(() => {});
    }),
  );
  const rejected = expect(result).rejects.toThrow("Execution deadline elapsed");
  await vi.advanceTimersByTimeAsync(200);
  await rejected;
  expect(options?.timeout).toBe(200);
  expect(options?.cancelSignal?.aborted).toBe(true);
  expect(cliProcessOptions()).toEqual({});
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the local timer after successful work", async () => {
  vi.useFakeTimers();
  await expect(withLocalDeadline(600_000, async () => "done")).resolves.toBe("done");
  expect(vi.getTimerCount()).toBe(0);
  expect(cliProcessOptions()).toEqual({});
});

it("clears the local timer after a synchronous throw", async () => {
  vi.useFakeTimers();
  await expect(
    withLocalDeadline(600_000, () => {
      throw new Error("read failed");
    }),
  ).rejects.toThrow("read failed");
  expect(vi.getTimerCount()).toBe(0);
  expect(cliProcessOptions()).toEqual({});
});

it("keeps its deadline timer active while facts are pending", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  const result = withLocalDeadline(50, () => new Promise<void>(() => {}));
  const timer = timers.mock.results[0]?.value as NodeJS.Timeout;
  const keepsProcessAlive = timer.hasRef();
  await expect(result).rejects.toThrow("Execution deadline elapsed");
  expect(keepsProcessAlive).toBe(true);
});
