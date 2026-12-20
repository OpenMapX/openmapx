import * as Location from "expo-location";
import { Platform } from "react-native";
import { ExpoLocationDriver } from "../location/ExpoLocationDriver";
import {
  createFakePhone,
  type ForegroundHarness,
  groundStartPackage,
  startForegroundHarness,
} from "./testing/foregroundHarness";

jest.mock("expo-location", () => ({ ...jest.requireActual("expo-location") }));

let harness: ForegroundHarness;
afterEach(async () => {
  await harness?.shutdown();
});

it.each([
  ["offline", "foreground"],
  ["online", "foreground"],
  ["online", "background"],
] as const)(
  "recovers Android guidance %s with %s location permission",
  async (connectivity, permission) => {
    jest.replaceProperty(Platform, "OS", "android");
    const phone = createFakePhone({ os: "android" });
    phone.location.permission = permission;
    phone.permissionScreens.disclosure = "foreground-only";
    const registrations: Location.LocationTaskOptions[] = [];
    jest
      .spyOn(Location, "hasStartedLocationUpdatesAsync")
      .mockImplementation(async () => phone.location.running);
    jest.spyOn(Location, "startLocationUpdatesAsync").mockImplementation(async (_, options) => {
      registrations.push(options ?? {});
      phone.location.running = true;
    });
    jest.spyOn(Location, "stopLocationUpdatesAsync").mockImplementation(async () => {
      phone.location.running = false;
    });
    let driver = new ExpoLocationDriver();
    phone.location.start = (profile, options) => driver.start(profile, options);
    phone.location.stop = () => driver.stop();
    phone.location.isRunning = () => driver.isRunning();
    harness = await startForegroundHarness({ phone });
    await harness.start(groundStartPackage());
    expect(registrations).toHaveLength(1);
    const stopWithApp = registrations[0]?.foregroundService?.killServiceOnDestroy;
    expect(stopWithApp).toBe(permission === "foreground");

    // Android TaskService skips restoration of a task with that flag.
    phone.location.running = !stopWithApp;
    phone.connectivity.set(connectivity);
    driver = new ExpoLocationDriver();
    harness = await harness.relaunch();
    await harness.setVisible(true);
    if (permission === "background") {
      expect(harness.recoveryEvents).toEqual(["session-started"]);
      expect(phone.location.running).toBe(true);
      expect(registrations.at(-1)?.foregroundService?.killServiceOnDestroy).toBe(false);
      return;
    }
    expect(harness.recoveryEvents).toEqual(["resume-required"]);
    expect(registrations).toHaveLength(1);

    expect(await harness.navigation.recovery.resume()).toBe("session-started");
    expect(registrations).toHaveLength(2);
    expect(registrations[1]?.foregroundService?.killServiceOnDestroy).toBe(true);
    expect(phone.location.running).toBe(true);
  },
);
