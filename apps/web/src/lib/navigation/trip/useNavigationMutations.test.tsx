import type { Route } from "@openmapx/core";
import { useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";
import { showGroundTrip } from "@/test/trips";

const runtime = vi.hoisted(() => ({
  commands: null as null | {
    stop: ReturnType<typeof vi.fn>;
    requestSnapshot: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("../../mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { CommandError } from "./tripCommands";
import { useTripEndFailure } from "./tripEndFailure";
import { useNavigationMutations } from "./useNavigationMutations";

const answering = (stop: () => Promise<void>) => {
  runtime.commands = { stop: vi.fn(stop), requestSnapshot: vi.fn(async () => undefined) };
  return runtime.commands;
};
const refusing = (error: Error) =>
  answering(async () => {
    throw error;
  });

const mutations = () => renderHook(() => useNavigationMutations()).result.current;
const isShown = () => useNavigationStore.getState().tripSessionId !== null;

beforeEach(() => {
  runtime.commands = null;
  useTripEndFailure.getState().dismiss();
  showGroundTrip({ mode: "driving", distance: 1, geometry: [] } as unknown as Route);
});

describe("ending a trip", () => {
  it.each([
    ["endNavigation", false],
    ["completeArrival", true],
  ] as const)("%s hides the trip once its session has ended it", async (how, arrived) => {
    const commands = answering(async () => {});
    const { [how]: end } = mutations();
    await expect(act(end)).resolves.toBe(true);
    expect(commands.stop).toHaveBeenCalledWith(arrived);
    expect(isShown()).toBe(false);
    expect(useTripEndFailure.getState().failure).toBeNull();
  });

  it.each(["endNavigation", "completeArrival"] as const)(
    "%s says so and asks how the trip stands when it is refused",
    async (how) => {
      const commands = refusing(new Error("refused"));
      const { [how]: end } = mutations();
      await expect(act(end)).resolves.toBe(false);
      expect(useTripEndFailure.getState().failure).toMatchObject({ kind: "refused" });
      expect(commands.requestSnapshot).toHaveBeenCalledTimes(1);
      expect(isShown()).toBe(true);
    },
  );

  it("does not hide a trip that is shown by the time the one before has ended", async () => {
    const next = { mode: "walking", distance: 1, geometry: [] } as unknown as Route;
    answering(async () => showGroundTrip(next, { sessionId: "another-trip" }));
    const { endNavigation } = mutations();
    await act(() => endNavigation());
    expect(useNavigationStore.getState().tripSessionId).toBe("another-trip");
  });

  it("is unconfirmed, not refused, when there was no answer", async () => {
    refusing(new CommandError("timeout"));
    const { endNavigation } = mutations();
    await act(() => endNavigation());
    await act(() => endNavigation());
    expect(useTripEndFailure.getState().failure).toEqual({ id: 2, kind: "unconfirmed" });
  });

  it("does not happen without a way to the session", async () => {
    const { completeArrival } = mutations();
    await expect(act(completeArrival)).resolves.toBe(false);
    expect(isShown()).toBe(true);
  });
});
