import { afterEach, expect, it, vi } from "vitest";
import { createApiClient } from "./client";
import {
  exportSavedList,
  listSavedListPlaces,
  listSavedLists,
  unwrapSavedResponse,
} from "./saved-sdk";
import { listReceivedListPlaces, unwrapSharingResponse } from "./sharing-sdk";

const client = createApiClient({ baseUrl: "https://saved.example", credentials: "omit" });
const listId = "0193e4a0-0000-7000-8000-000000000001";
const headers = { "cache-control": "private, no-store", pragma: "no-cache", vary: "Cookie" };
afterEach(() => vi.unstubAllGlobals());

it("allows saved exports up to the import file limit and honors a lower caller budget", async () => {
  const limit = 200 * 1024 * 1024;
  let declared = limit;
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response("<gpx/>", {
        headers: {
          "content-type": "application/gpx+xml",
          "content-disposition": "attachment; filename=trip.gpx",
          "content-length": String(declared),
        },
      }),
  );
  const read = async (maxDownloadBytes?: number) =>
    unwrapSavedResponse(
      await exportSavedList(listId, { format: "gpx" }, { client, maxDownloadBytes }),
    );
  expect((await read()).size).toBe(6);
  await expect(read(40 * 1024 * 1024)).rejects.toThrow();
  declared++;
  await expect(read()).rejects.toThrow();
});

it.each(["saved", "received"])(
  "reads a complete %s list above 8 MiB and respects a smaller caller budget",
  async (kind) => {
    const receipt = { sourceId: "provider", name: "Publisher", attributionText: "x".repeat(60000) };
    const places = Array.from({ length: 150 }, (_, i) => ({
      id: `0193e4a0-0000-7000-8000-${String(i).padStart(12, "0")}`,
      listId,
      name: `Place ${i}`,
      address: null,
      lat: 52,
      lng: 13,
      placeId: null,
      fieldContributors: { name: [receipt] },
      ...(kind === "saved"
        ? { note: "Private", sortOrder: i, createdAt: "2026-10-01T00:00:00Z" }
        : {}),
    }));
    const body = JSON.stringify({ places });
    expect(body.length).toBeGreaterThan(8 * 1024 * 1024);
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(body, {
          headers: { ...headers, "content-type": "application/json" },
        }),
    );
    const read = async (maxJsonBytes?: number) => {
      const options = { client, maxJsonBytes };
      return kind === "saved"
        ? unwrapSavedResponse(await listSavedListPlaces(listId, options))
        : unwrapSharingResponse(await listReceivedListPlaces(listId, options));
    };
    expect(await read()).toEqual({ places });
    await expect(read(1024)).rejects.toThrow();
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { places: [] },
        {
          headers: { ...headers, "content-length": String(128 * 1024 * 1024 + 1) },
        },
      ),
    );
    await expect(read()).rejects.toThrow();
  },
);

it("keeps the generic response limit for list metadata", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { lists: [] },
      {
        headers: { "content-length": String(8 * 1024 * 1024 + 1) },
      },
    ),
  );
  await expect(listSavedLists({ client })).rejects.toThrow();
});
