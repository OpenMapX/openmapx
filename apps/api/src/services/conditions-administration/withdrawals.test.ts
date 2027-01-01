import * as sample from "@openmapx/core/conditions-administration/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  target: {} as object | null,
  status: {} as { restricted: number; adopted: number } | Error,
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
const started = async () => {
  vi.resetModules();
  return (await import("./withdrawals")).clearWithdrawn;
};

describe("answers made of data that was withdrawn", () => {
  beforeEach(() => {
    mocks.kept.clear();
    mocks.clear.mockClear();
    mocks.target = {};
    mocks.status = { restricted: 11, adopted: 12 };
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
