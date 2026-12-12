import { carDestinationsSchema } from "@openmapx/core/navigation";
import { getDatabase } from "../storage/database";
import { migrateSessionSchema } from "../storage/migrations";
import { openTestDatabase } from "../storage/testing/nodeSqliteDatabase";
import { readCarDestinations, receiveCarDestinations } from "./receiveCarDestinations";

jest.mock("../storage/database", () => ({ getDatabase: jest.fn() }));
const mockDestinations = jest.fn();
const mockCar = jest.fn((): { destinations: typeof mockDestinations } | null => ({
  destinations: mockDestinations,
}));
jest.mock("../car/nativeCar", () => ({ nativeCar: () => mockCar() }));
it("persists minimal scoped places, replaces accounts, clears on logout and instance changes", async () => {
  const database = openTestDatabase();
  await migrateSessionSchema(database, 1_000);
  (getDatabase as jest.Mock).mockResolvedValue(database);
  const payload = carDestinationsSchema.parse({
    account: "a",
    recent: [],
    saved: [{ id: "p", label: "Place", coordinates: [13, 52] }],
    locale: "de",
    units: "imperial",
    avoidHighways: false,
    avoidTolls: false,
    avoidFerries: false,
    avoidClosures: false,
    voiceEnabled: true,
    keepScreenOn: true,
    voiceTiming: "normal",
  });
  try {
    await receiveCarDestinations("https://one.example", payload);
    expect(readCarDestinations("https://one.example")).toEqual(payload);
    const write = jest.spyOn(database, "runAsync").mockRejectedValueOnce(new Error("storage full"));
    await expect(
      receiveCarDestinations("https://one.example", { ...payload, account: "b", saved: [] }),
    ).rejects.toThrow("storage full");
    write.mockRestore();
    expect(JSON.parse(mockDestinations.mock.calls.at(-1)?.[0])).toMatchObject({
      account: "b",
      saved: [],
      recent: [],
    });
    // A reconnect before retry must not replay the still-readable row.
    expect(readCarDestinations("https://one.example")).toBeNull();
    await receiveCarDestinations("https://one.example", { ...payload, saved: [] }, true);
    expect(readCarDestinations("https://one.example")).toEqual(payload);
    await receiveCarDestinations(
      "https://one.example",
      { ...payload, account: "b", saved: [] },
      true,
    );
    expect(readCarDestinations("https://one.example")?.saved).toEqual([]);
    await receiveCarDestinations("https://one.example", { ...payload, account: null });
    expect(readCarDestinations("https://one.example")?.saved).toEqual([]);
    expect(readCarDestinations("https://two.example")).toBeNull();
    mockCar.mockReturnValueOnce(null);
    await expect(receiveCarDestinations("https://one.example", payload)).rejects.toThrow(
      "unavailable",
    );
    expect(readCarDestinations("https://one.example")).toBeNull();
  } finally {
    await database.closeAsync();
  }
});
