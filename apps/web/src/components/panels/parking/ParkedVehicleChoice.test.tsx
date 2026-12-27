import {
  configureStorage,
  type PersonalVehicle,
  readLocalParked,
  writeGarageOwner,
  writeLocalParked,
  writeLocalVehicles,
} from "@openmapx/core";
import { beforeEach, expect, it, vi } from "vitest";
import { localStorageAdapter } from "@/lib/storage";
import { act, createQueryWrapper, renderHook, screen, userEvent, waitFor } from "@/test";
import { ParkedVehicleChoice } from "./ParkedVehicleChoice";
import { useSaveParking } from "./useSaveParking";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/lib/mobile/useForegroundLocation", () => ({
  useForegroundLocation: () => async () => ({ status: "ok", fix: { lat: 53, lng: 7 } }),
}));

const AT = "2026-09-01T10:00:00.000Z";
const vehicle = (id: string, kind: "car" | "motorcycle", isDefault = false): PersonalVehicle => ({
  id,
  name: `My ${id}`,
  kind,
  powertrain: "petrol",
  isDefault,
  presetId: null,
  ev: null,
  fuelConsumptionLPer100Km: null,
  createdAt: AT,
  updatedAt: AT,
});

/** The latitude of the pin each vehicle has. */
const spots = () => Object.fromEntries(readLocalParked().map((pin) => [pin.vehicleId, pin.lat]));

function parking() {
  const Wrapper = createQueryWrapper();
  return renderHook(useSaveParking, {
    wrapper: ({ children }) => (
      <Wrapper>
        {children}
        <ParkedVehicleChoice />
      </Wrapper>
    ),
  }).result;
}

beforeEach(() => {
  localStorage.clear();
  configureStorage(localStorageAdapter);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  writeGarageOwner("local");
  writeLocalVehicles([vehicle("car", "car", true), vehicle("motorcycle", "motorcycle")]);
});

it("keeps the spot saved by hand for one vehicle when another one is parked", async () => {
  const result = parking();
  await act(() => result.current.saveAt([6, 50], {}));
  expect(spots()).toEqual({ null: 50 });

  const second = result.current.saveAt([6, 51], {});
  await userEvent.click(await screen.findByRole("button", { name: "My motorcycle" }));
  await expect(second).resolves.toBe("saved");
  expect(spots()).toEqual({ null: 50, motorcycle: 51 });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("saves nothing when the question is cancelled", async () => {
  const result = parking();
  await act(() => result.current.saveAt([6, 50], {}));
  const second = result.current.saveAt([6, 51], {});
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await expect(second).resolves.toBe("cancelled");
  expect(spots()).toEqual({ null: 50 });
});

it("says which spot an answer replaces, and asks again when that one has changed", async () => {
  const result = parking();
  await act(() => result.current.saveAt([6, 50], {}));
  const second = result.current.saveAt([6, 51], {});
  const without = await screen.findByRole("button", {
    name: /^No vehicle ?Replaces the location saved/,
  });
  // Another tab moves the pin that would be replaced.
  writeLocalParked(readLocalParked().map((pin) => ({ ...pin, lat: 50.5 })));
  await userEvent.click(without);
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(spots()).toEqual({ null: 50.5 });
  await userEvent.click(await screen.findByRole("button", { name: /^No vehicle/ }));
  await expect(second).resolves.toBe("saved");
  expect(spots()).toEqual({ null: 51 });
});

it("asks after a drive when the default of several cars and the place without a vehicle are taken", async () => {
  writeLocalVehicles([vehicle("car", "car", true), vehicle("van", "car")]);
  const result = parking();
  const arrive = () => result.current.saveHere({ source: "arrival", mode: "driving" });
  await act(() => result.current.saveAt([6, 50], {}));
  await act(arrive);
  expect(spots()).toEqual({ null: 50, car: 53 });
  const third = arrive();
  await userEvent.click(await screen.findByRole("button", { name: "My van" }));
  await expect(third).resolves.toBe("saved");
  expect(spots()).toEqual({ null: 50, car: 53, van: 53 });
});

it("asks nothing with one vehicle, whose new spot replaces the previous one", async () => {
  writeLocalVehicles([vehicle("car", "car", true)]);
  const result = parking();
  await act(() => result.current.saveAt([6, 50], {}));
  await act(() => result.current.saveAt([6, 51], {}));
  expect(spots()).toEqual({ car: 51 });
});
