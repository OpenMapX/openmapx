import * as sample from "@openmapx/core/conditions-administration/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  target: {} as object | null,
  status: {} as { restricted: number; adopted: number } | Error,
  /** Holds the answer of the service back, after it was made. */
  hold: undefined as Promise<void> | undefined,
  asked: 0,
  kept: new Map<string, string>(),
  clear: vi.fn(async (_patterns: readonly string[]) => ({ deleted: 0, patterns: [] })),
}));
vi.mock("./target", () => ({
  readConditionsAdministration: async () => ({ target: mocks.target }),
}));
vi.mock("@openmapx/core/conditions-administration", () => ({
  getStatus: async () => {
    if (mocks.status instanceof Error) throw mocks.status;
    const { restricted, adopted } = mocks.status;
    mocks.asked++;
    await mocks.hold;
    const [primary, ...others] = sample.status.roles;
    return {
      ...sample.status,
      restricted,
      roles: [{ ...primary, adoptedRevision: adopted }, ...others],
    };
  },
}));
vi.mock("../../redis", () => ({
  redis: {
    get: async (key: string) => mocks.kept.get(key) ?? null,
    set: async (key: string, value: string) => void mocks.kept.set(key, value),
  },
}));
vi.mock("../clear-caches", () => ({
  APP_CACHE_GLOBS: ["int:*", "cache:*"],
  clearCaches: mocks.clear,
}));

/** As a process that has just started. */
const startedModule = () => {
  vi.resetModules();
  return import("./withdrawals");
};
const started = async () => (await startedModule()).clearWithdrawn;

describe("answers made of data that was withdrawn", () => {
  beforeEach(() => {
    mocks.kept.clear();
    mocks.clear.mockClear();
    mocks.target = {};
    mocks.status = { restricted: 11, adopted: 12 };
    mocks.hold = undefined;
    mocks.asked = 0;
  });

  it("are all dropped once the service took a use back, and again once its process follows", async () => {
    const look = await started();
    await look();
    mocks.clear.mockClear();
    await look();
    expect(mocks.clear).not.toHaveBeenCalled();
    // Denied on the host: nobody told this API.
    mocks.status = { restricted: 13, adopted: 12 };
    await look();
    expect(mocks.clear).toHaveBeenCalledExactlyOnceWith(["int:*", "cache:*"]);
    // Until the process that answers followed, an old answer could have been kept again.
    mocks.status = { restricted: 13, adopted: 13 };
    await look();
    expect(mocks.clear).toHaveBeenCalledTimes(2);
    // An approval takes nothing back.
    mocks.status = { restricted: 13, adopted: 14 };
    await look();
    expect(mocks.clear).toHaveBeenCalledTimes(2);
  });

  it("are dropped at the next start when it happened while no API ran", async () => {
    await (await started())();
    mocks.clear.mockClear();
    await (await started())();
    expect(mocks.clear).not.toHaveBeenCalled();
    mocks.status = { restricted: 12, adopted: 12 };
    await (await started())();
    expect(mocks.clear).toHaveBeenCalledOnce();
  });

  it("are dropped without delay when it happens while a look is under way", async () => {
    const look = await started();
    await look();
    mocks.clear.mockClear();
    mocks.asked = 0;
    let release!: () => void;
    mocks.hold = new Promise((done) => (release = done));
    const early = look();
    await vi.waitFor(() => expect(mocks.asked).toBe(1));
    mocks.status = { restricted: 13, adopted: 13 };
    const denied = [look(), look()];
    release();
    await early;
    expect(mocks.clear).not.toHaveBeenCalled();
    await Promise.all(denied);
    expect(mocks.clear).toHaveBeenCalledOnce();
    // One look more serves everybody who asked meanwhile.
    expect(mocks.asked).toBe(2);
  });

  it("are not looked for without a pause while the service is slow", async () => {
    vi.useFakeTimers();
    const { watchWithdrawals } = await startedModule();
    let release!: () => void;
    mocks.hold = new Promise((done) => (release = done));
    const stop = watchWithdrawals(vi.fn());
    try {
      await vi.advanceTimersByTimeAsync(12_000);
      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.asked).toBe(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("are tried again after a clear that failed, and left alone without a local service", async () => {
    const look = await started();
    mocks.clear.mockRejectedValueOnce(new Error("no Redis"));
    await expect(look()).rejects.toThrow("no Redis");
    await look();
    expect(mocks.clear).toHaveBeenCalledTimes(2);
    mocks.target = null;
    mocks.status = new Error("must not be asked");
    await look();
    expect(mocks.clear).toHaveBeenCalledTimes(2);
  });
});
