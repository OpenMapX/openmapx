import * as runtime from "../config/runtimeConfig";
import * as storage from "../storage/database";
import { migrateSessionSchema } from "../storage/migrations";
import {
  CURRENT_INSTANCE,
  INSERT_PROCESSED_COMMAND,
  INSERT_SCHEDULED_ALERT,
  SELECT_INSTANCE,
  UPSERT_ACTIVE,
  UPSERT_CAR_DESTINATIONS,
  UPSERT_TERMINAL_ACK,
} from "../storage/sql";
import { openTestDatabase } from "../storage/testing/nodeSqliteDatabase";
import {
  deleteInstanceArchives,
  hostConflict,
  instanceConfig,
  listInstances,
  normalizeOrigin,
  removeInstance,
  selectedConfig,
  selectInstance,
} from "./instances";
import { serverReducer } from "./serverReducer";

const origin = "https://maps.example.org";
const defaults = {
  webOrigin: origin,
  apiOrigin: "https://api.example.org",
  webHost: "maps.example.org",
  scheme: "openmapx",
  appId: "org.openmapx.app",
  release: true,
  feasibilityMode: false,
};

it("normalizes an exact web origin and preserves only the default's separate API", () => {
  expect(normalizeOrigin(" MAPS.Example.org:443/ ", true)).toBe(origin);
  expect(normalizeOrigin("http://localhost:3000", false)).toBe("http://localhost:3000");
  expect(instanceConfig(defaults, origin)).toBe(defaults);
  const added = "https://second.example.org:8443";
  expect(instanceConfig(defaults, added)).toMatchObject({
    webOrigin: added,
    apiOrigin: added,
    webHost: "second.example.org",
  });
  expect(hostConflict(`${origin}:8443`, [{ origin, label: "maps" }])).toBe(true);
  expect(hostConflict(added, [{ origin, label: "maps" }])).toBe(false);
});
it("requires the ASCII spelling of an international host before comparing ports", () => {
  expect(normalizeOrigin("bücher.example", true)).toBeNull();
  expect(normalizeOrigin("b%C3%BCcher.example", true)).toBeNull();
  const origin = "https://xn--bcher-kva.example";
  expect(normalizeOrigin("XN--BCHER-KVA.example", true)).toBe(origin);
  expect(hostConflict(`${origin}:8443`, [{ origin, label: "maps" }])).toBe(true);
});

it.each([
  "http://example.org",
  "https://user:pass@example.org",
  "ftp://example.org",
  "https://maps.example.org.",
  "maps.example.org/path",
  "https://example.org?redirect=example.com",
  "example.org#fragment",
  "",
  "https://",
  "https://host:99999",
  "example.org\\@another.org",
])("refuses unsafe release input %s", (input) => expect(normalizeOrigin(input, true)).toBeNull());

it("requires a successful current probe before showing confirmation", () => {
  const checking = serverReducer({ step: "edit", input: origin }, { type: "check", origin });
  const done = { type: "checked", origin, result: "ok" } as const;
  expect(serverReducer(checking, done)).toEqual({ step: "confirm", origin });
  expect(serverReducer(checking, { ...done, origin: "https://other.example" })).toBe(checking);
  expect(serverReducer(checking, { ...done, result: "updateRequired" })).toEqual({
    step: "edit",
    input: origin,
    error: "updateRequired",
  });
  expect(serverReducer(serverReducer(checking, { type: "back" }), done)).toEqual({ step: "list" });
});

it("repairs selection on startup and keeps the trip owner selected when guidance ends", async () => {
  const db = openTestDatabase();
  const other = "https://other.example";
  jest.spyOn(runtime, "getRuntimeConfig").mockReturnValue(defaults);
  jest.spyOn(storage, "getDatabase").mockResolvedValue(db);
  try {
    await migrateSessionSchema(db, 100, origin);
    await selectInstance(db, other, 200);
    await db.runAsync(UPSERT_ACTIVE, ["s", 1, "ground", "active", 1, 1, 1000, "{}", other]);
    await db.runAsync(SELECT_INSTANCE, [origin]);
    expect(await selectedConfig()).toMatchObject({ webOrigin: other, apiOrigin: other });
    expect(await db.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin: other });
    await db.execAsync("UPDATE active_navigation SET instance = 'https://unknown.example'");
    await expect(selectedConfig()).rejects.toThrow("No saved server");
    await db.execAsync("DELETE FROM active_navigation");
    expect((await selectedConfig()).webOrigin).toBe(other);
  } finally {
    jest.restoreAllMocks();
    await db.closeAsync();
  }
});

it("persists selection, refuses port aliases and blocks switching until the trip ends", async () => {
  const db = openTestDatabase();
  try {
    await migrateSessionSchema(db, 100, origin);
    expect(await selectInstance(db, `${origin}:8443`, 200)).toBe("hostConflict");
    const other = "https://second.example.org";
    expect(await selectInstance(db, other, 300)).toBe("selected");
    await migrateSessionSchema(db, 400, origin);
    expect(await db.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin: other });
    expect(await listInstances(db)).toHaveLength(2);
    await db.runAsync(UPSERT_ACTIVE, ["s", 1, "ground", "active", 1, 1, 1000, "{}", other]);
    await db.runAsync(INSERT_SCHEDULED_ALERT, ["a", "s", 1, 2, 1, other]);
    expect(await db.getFirstAsync("SELECT instance FROM active_navigation")).toEqual({
      instance: other,
    });
    expect(await db.getFirstAsync("SELECT instance FROM scheduled_alerts")).toEqual({
      instance: other,
    });
    expect(await selectInstance(db, origin, 500)).toBe("activeTrip");
    expect(await db.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin: other });
    await db.execAsync("DELETE FROM active_navigation");
    expect(await selectInstance(db, origin, 600)).toBe("selected");
    expect(
      await db.getFirstAsync("SELECT added_at_ms,last_used_at_ms FROM instances WHERE origin = ?", [
        origin,
      ]),
    ).toEqual({ added_at_ms: 100, last_used_at_ms: 600 });
  } finally {
    await db.closeAsync();
  }
});

it("rolls back the selection and all local records on a purge failure, then removes only the target", async () => {
  const db = openTestDatabase();
  const added = "https://other.example";
  try {
    await migrateSessionSchema(db, 100, origin);
    await selectInstance(db, added, 200);
    for (const server of [origin, added]) {
      await db.runAsync(UPSERT_TERMINAL_ACK, [server, "s", "ground", "stopped", 1, 200]);
      await db.runAsync(INSERT_PROCESSED_COMMAND, [server, "m", "s", "{}", 200, 400]);
      await db.runAsync(INSERT_SCHEDULED_ALERT, [server, "s", 1, 2, 1, server]);
    }
    await db.runAsync(UPSERT_CAR_DESTINATIONS, [added, "{}"]);
    const clear = jest
      .fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue(undefined);
    const remove = () => removeInstance(db, added, added, origin, clear);
    await expect(remove()).rejects.toThrow("unavailable");
    expect(await db.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin: added });
    expect(await listInstances(db)).toHaveLength(2);
    const queries = [
      "SELECT instance FROM terminal_ack",
      "SELECT instance FROM processed_commands",
      "SELECT instance FROM scheduled_alerts",
    ];
    for (const query of queries) expect(await db.getAllAsync(query)).toHaveLength(2);
    expect(await db.getFirstAsync("SELECT instance FROM car_destinations")).toEqual({
      instance: added,
    });
    expect(await remove()).toBe("removed");
    expect(await db.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin });
    expect(await listInstances(db)).toEqual([{ origin, label: defaults.webHost }]);
    for (const query of queries)
      expect(await db.getAllAsync(query)).toEqual([{ instance: origin }]);
    // A late reply or destination write from the detached page cannot undo the purge.
    expect(
      (await db.runAsync(INSERT_PROCESSED_COMMAND, [added, "late", "s", "{}", 200, 400])).changes,
    ).toBe(0);
    expect((await db.runAsync(UPSERT_CAR_DESTINATIONS, [added, "{}"])).changes).toBe(0);
    expect(await db.getFirstAsync("SELECT instance FROM car_destinations")).toBeNull();
  } finally {
    await db.closeAsync();
  }
});

it("protects the default and trip owner while allowing removal of an idle server", async () => {
  const db = openTestDatabase();
  const added = "https://other.example";
  const idle = "https://idle.example";
  const clear = jest.fn();
  try {
    await migrateSessionSchema(db, 100, origin);
    await selectInstance(db, idle, 200);
    await selectInstance(db, added, 300);
    await db.runAsync(UPSERT_ACTIVE, ["s", 1, "ground", "active", 1, 1, 1000, "{}", added]);
    await expect(removeInstance(db, origin, added, origin, clear)).rejects.toThrow("default");
    expect(await removeInstance(db, added, added, origin, clear)).toBe("removeTrip");
    expect(clear).not.toHaveBeenCalled();
    expect(await removeInstance(db, idle, added, origin, clear)).toBe("removed");
    expect(await db.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin: added });
    expect(await db.getFirstAsync("SELECT instance FROM active_navigation")).toEqual({
      instance: added,
    });
    expect(clear).toHaveBeenCalledTimes(1);
  } finally {
    await db.closeAsync();
  }
});

it("deletes a removed server's native archive directory when the module is available", async () => {
  const deleteInstance = jest.fn().mockResolvedValue(undefined);
  await deleteInstanceArchives(
    "https://second.example.org",
    { available: async () => true, deleteInstance },
    async () => "f".repeat(64),
  );
  expect(deleteInstance).toHaveBeenCalledWith("f".repeat(64));

  const skipped = jest.fn().mockResolvedValue(undefined);
  await deleteInstanceArchives(
    "https://second.example.org",
    { available: async () => false, deleteInstance: skipped },
    async () => "f".repeat(64),
  );
  expect(skipped).not.toHaveBeenCalled();
});
