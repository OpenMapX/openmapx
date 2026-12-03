import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { extensionCatalogSource } from "../db/extension-lifecycle-schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresContainer>> | null,
}));
vi.mock("../db", () => ({
  get db() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.db;
  },
}));

import {
  addOperatorSource,
  listOperatorSources,
  removeOperatorSource,
} from "./extension-catalog-sources";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("the operator's catalogue sources", () => {
  const first = "https://first.example.test/catalog.json";
  const second = "https://second.example.test/catalog.json";
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresContainer();
  }, 90_000);
  afterAll(async () => {
    await state.fixture?.stop();
  });
  beforeEach(async () => {
    await state.fixture?.db.delete(extensionCatalogSource);
  });

  it("lists added sources in the order they were added", async () => {
    await addOperatorSource(second, "Second");
    await addOperatorSource(first, "First");
    expect(await listOperatorSources()).toEqual([
      { url: second, label: "Second", isDefault: false },
      { url: first, label: "First", isDefault: false },
    ]);
  });

  it("treats adding a listed source again as a no-op that keeps its label", async () => {
    await addOperatorSource(first, "First");
    await addOperatorSource(first, "Renamed");
    expect(await listOperatorSources()).toEqual([{ url: first, label: "First", isDefault: false }]);
  });

  it("removes a source, and treats removing an absent one as a no-op", async () => {
    await addOperatorSource(first, "First");
    await addOperatorSource(second, "Second");
    await removeOperatorSource(first);
    await removeOperatorSource("https://absent.example.test/catalog.json");
    await removeOperatorSource(first);
    expect(await listOperatorSources()).toEqual([
      { url: second, label: "Second", isDefault: false },
    ]);
  });
});
