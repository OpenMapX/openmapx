import { getDatabase } from "../storage/database";
import { migrateSessionSchema } from "../storage/migrations";
import { openTestDatabase } from "../storage/testing/nodeSqliteDatabase";
import { getTripCore, resetTripCore } from "./tripCore";

jest.mock("../storage/database", () => ({ getDatabase: jest.fn() }));

const openDatabase = jest.mocked(getDatabase);
const database = openTestDatabase();

beforeAll(async () => {
  await migrateSessionSchema(database, 1_700_000_000_000);
});
beforeEach(() => {
  resetTripCore();
  openDatabase.mockReset().mockResolvedValue(database);
});
afterAll(() => database.closeAsync());

it("gives every composition of the process the same stored trip and the same queue", async () => {
  const [app, headless] = await Promise.all([
    getTripCore("https://openmapx.test"),
    getTripCore("https://openmapx.test"),
  ]);

  expect(openDatabase).toHaveBeenCalledTimes(1);
  expect(headless.repository).toBe(app.repository);
  expect(headless.executor).toBe(app.executor);
});

it("keeps the queue, but not the trips, when another server is selected", async () => {
  const first = await getTripCore("https://openmapx.test");
  const second = await getTripCore("https://second.test");

  expect(first.repository.instance).toBe("https://openmapx.test");
  expect(second.repository.instance).toBe("https://second.test");
  expect(second.executor).toBe(first.executor);
  expect(openDatabase).toHaveBeenCalledTimes(1);
});

it("opens the store again after it could not be opened", async () => {
  openDatabase.mockRejectedValueOnce(new Error("disk is full"));

  await expect(getTripCore("https://openmapx.test")).rejects.toThrow("disk is full");
  await expect(getTripCore("https://openmapx.test")).resolves.toBeDefined();
});
