import * as Location from "expo-location";
import { ExpoLocationDriver } from "./ExpoLocationDriver";
import type { CurrentFixOptions } from "./LocationDriver";

jest.mock("expo-location", () => ({ ...jest.requireActual("expo-location") }));

const OPTIONS: CurrentFixOptions = { accuracy: "precise", timeoutMs: 2_000, maxAgeMs: 10_000 };
const POSITION = {
  timestamp: 1_000,
  coords: {
    longitude: 13.4,
    latitude: 52.5,
    accuracy: 8,
    altitude: null,
    altitudeAccuracy: null,
    heading: null,
    speed: null,
  },
};

describe("ExpoLocationDriver.getCurrentFix", () => {
  let lastKnown: jest.SpiedFunction<typeof Location.getLastKnownPositionAsync>;
  let current: jest.SpiedFunction<typeof Location.getCurrentPositionAsync>;

  beforeEach(() => {
    jest.useFakeTimers();
    lastKnown = jest.spyOn(Location, "getLastKnownPositionAsync").mockResolvedValue(null);
    current = jest.spyOn(Location, "getCurrentPositionAsync").mockResolvedValue(POSITION);
    jest.spyOn(Location, "hasStartedLocationUpdatesAsync").mockResolvedValue(false);
  });
  afterEach(() => jest.useRealTimers());

  it("answers with the position the sensor reads", async () => {
    await expect(new ExpoLocationDriver().getCurrentFix(OPTIONS)).resolves.toMatchObject({
      coords: [13.4, 52.5],
      accuracy: 8,
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ["the sensor never answers", () => current.mockReturnValue(new Promise(() => {}))],
    ["the last known position never comes", () => lastKnown.mockReturnValue(new Promise(() => {}))],
  ])("answers nothing at the deadline when %s", async (_label, hang) => {
    hang();
    const settled = jest.fn();
    const fix = new ExpoLocationDriver().getCurrentFix(OPTIONS);
    void fix.then(settled);
    await jest.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(null);
  });

  it("answers nothing when the sensor refuses", async () => {
    current.mockRejectedValue(new Error("denied"));
    await expect(new ExpoLocationDriver().getCurrentFix(OPTIONS)).resolves.toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });
});
