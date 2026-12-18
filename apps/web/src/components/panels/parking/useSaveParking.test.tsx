import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  save: vi.fn(async () => ({ id: "p1" })),
  local: [] as { id: string }[],
  defaultVehicle: null as { id: string } | null,
  fix: { status: "ok", fix: { lat: 51.55, lng: 6.6, accuracy: 8 } } as unknown,
  reverse: vi.fn(async () => ({ address: "Unter den Linden 37" }) as { address: string } | null),
}));

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSaveParkedLocation: () => ({ mutateAsync: state.save, isPending: false }),
  useDefaultVehicle: () => state.defaultVehicle,
  useGarageIdentity: () => (state.local.length ? "local" : "account"),
  readLocalVehicles: () => state.local,
  apiClient: { get: state.reverse },
}));

vi.mock("@/lib/mobile/useForegroundLocation", () => ({
  useForegroundLocation: () => async () => state.fix,
}));

import { useSaveParking } from "./useSaveParking";

beforeEach(() => {
  state.save.mockClear();
  state.reverse.mockClear();
  state.defaultVehicle = null;
  state.local = [];
  state.fix = { status: "ok", fix: { lat: 51.55, lng: 6.6, accuracy: 8 } };
});

describe("useSaveParking", () => {
  it("saves an explicit coordinate as a manual save", async () => {
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveAt([6.6, 51.55], { address: "Am Kuhteich 42" })).resolves.toBe(
      "saved",
    );
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({
        lat: 51.55,
        lng: 6.6,
        address: "Am Kuhteich 42",
        source: "manual",
        accuracyMeters: null,
      }),
    );
  });

  it("takes a fresh fix for saveHere and records its accuracy", async () => {
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveHere()).resolves.toBe("saved");
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({ source: "device", accuracyMeters: 8 }),
    );
  });

  it("assigns the default vehicle when there is one", async () => {
    state.defaultVehicle = { id: "v1" };
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveAt([6.6, 51.55], {});
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ vehicleId: "v1" }));
  });

  it("cancels a GPS save if sign-in retired the local vehicle while waiting for the fix", async () => {
    state.defaultVehicle = { id: "local-car" };
    state.local = [state.defaultVehicle];
    const fix = Promise.withResolvers<unknown>();
    state.fix = fix.promise;
    const { result, rerender } = renderHook(() => useSaveParking());
    const saving = result.current.saveHere();
    state.local = [];
    state.defaultVehicle = { id: "imported-car" };
    rerender();
    fix.resolve({ status: "ok", fix: { lat: 51.55, lng: 6.6, accuracy: 8 } });
    await expect(saving).resolves.toBe("failed");
    expect(state.save).not.toHaveBeenCalled();
  });

  it("reports an unavailable fix without calling the mutation", async () => {
    state.fix = { status: "denied" };
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveHere()).resolves.toBe("unavailable");
    expect(state.save).not.toHaveBeenCalled();
  });

  it("reports a failed write", async () => {
    state.save.mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveAt([6.6, 51.55], {})).resolves.toBe("failed");
  });

  it("allows an arrival save to be labelled as such", async () => {
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveHere({ source: "arrival" });
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ source: "arrival" }));
  });

  it("does not send a parking fix to the geocoder", async () => {
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveHere()).resolves.toBe("saved");
    expect(state.reverse).not.toHaveBeenCalled();
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ address: null }));
  });
});
