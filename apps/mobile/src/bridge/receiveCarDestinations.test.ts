import {
  type CarDestinations,
  carDestinationsSchema,
  MOBILE_PROTOCOL_MAX,
} from "@openmapx/core/navigation";
import { groundSettingsFixture } from "@openmapx/navigation-session/testing";
import { getDatabase } from "../storage/database";
import { migrateSessionSchema } from "../storage/migrations";
import { openTestDatabase } from "../storage/testing/nodeSqliteDatabase";
import { createShellBridge } from "./createShellBridge";
import { readCarDestinations, receiveCarDestinations } from "./receiveCarDestinations";

jest.mock("../storage/database", () => ({ getDatabase: jest.fn() }));
const mockDestinations = jest.fn();
const mockCar = jest.fn((): { destinations: typeof mockDestinations } | null => ({
  destinations: mockDestinations,
}));
jest.mock("../car/nativeCar", () => ({ nativeCar: () => mockCar() }));
const payload = carDestinationsSchema.parse({
  account: "a",
  recent: [],
  saved: [{ id: "p", label: "Place", coordinates: [13, 52] }],
  locale: "de",
  units: "imperial",
  avoidHighways: false,
  avoidTolls: false,
  avoidFerries: false,
  settings: groundSettingsFixture(),
});

it("persists minimal scoped places, replaces accounts, clears on logout and instance changes", async () => {
  const database = openTestDatabase();
  await migrateSessionSchema(database, 1_000, "https://one.example");
  (getDatabase as jest.Mock).mockResolvedValue(database);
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

it.each([
  { account: null, stall: "write" },
  { account: null, stall: "publication" },
  { account: "b", stall: "rejected write" },
  { account: "a", stall: "write" },
])(
  "revokes screen and reconnect before a stalled $stall settles for $account",
  async ({ account, stall }) => {
    const database = openTestDatabase();
    await migrateSessionSchema(database, 1_000, "https://one.example");
    (getDatabase as jest.Mock).mockResolvedValue(database);
    const webOrigin = "https://one.example";
    const { bridge, registry } = createShellBridge({ webOrigin, inject: jest.fn() });
    const channelNonce = "a".repeat(43);
    registry.adoptDocument(channelNonce, Date.now());
    registry.completeHandshake(channelNonce, {
      webBuildId: "test",
      protocolVersion: MOBILE_PROTOCOL_MAX,
    });
    const send = (messageId: string, value: CarDestinations) =>
      bridge.receive({
        url: webOrigin,
        data: JSON.stringify({
          channelNonce,
          messageId,
          type: "destinations.update",
          protocolVersion: MOBILE_PROTOCOL_MAX,
          sentAtMs: Date.now(),
          payload: { ...value, preserveSaved: false },
        }),
      });
    try {
      expect(await send("initial", payload)).toMatchObject({ status: "handled" });
      expect(readCarDestinations(webOrigin)).toEqual(payload);
      let start!: () => void;
      let resume!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const stalled = new Promise<void>((resolve) => {
        resume = resolve;
      });
      if (stall === "publication") {
        mockDestinations.mockImplementationOnce(() => {
          start();
          return stalled;
        });
      } else {
        const run = database.runAsync.bind(database);
        jest.spyOn(database, "runAsync").mockImplementationOnce(async (...args) => {
          start();
          await stalled;
          if (stall === "rejected write") throw new Error("storage full");
          return run(...args);
        });
      }
      const older = send("older", payload);
      await started;
      mockDestinations.mockClear();
      const replacement: CarDestinations = {
        ...payload,
        account,
        saved: account === "b" ? [{ id: "b", label: "Other", coordinates: [6, 50] }] : [],
      };
      const next = send("next", replacement);
      const replay = readCarDestinations(webOrigin);
      const screen = mockDestinations.mock.calls.at(-1)?.[0];
      resume();
      const [oldResult, newResult] = await Promise.all([older, next]);
      expect(replay).toBeNull();
      expect(JSON.parse(screen)).toEqual({ ...replacement, saved: [] });
      for (const [json] of mockDestinations.mock.calls) {
        expect(JSON.parse(json).account).toBe(account);
        expect(JSON.parse(json).saved).not.toEqual(payload.saved);
      }
      expect(oldResult.status).toBe("failed");
      expect(newResult.status).toBe("handled");
      expect(readCarDestinations(webOrigin)).toEqual(replacement);
    } finally {
      await database.closeAsync();
    }
  },
);
