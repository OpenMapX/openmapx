import "fake-indexeddb/auto";
import { ApiClientError, apiClient, useCategorySearchStore } from "@openmapx/core";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OfflinePackageResolver } from "@/lib/offlineAreas/packageResolver";
import { type DownloadedArea, downloadedAreas } from "@/lib/offlineSearch/mapTile.fixtures";
import { act, cleanup, createQueryWrapper, renderHook, waitFor } from "@/test";
import { useExploreResultsAnywhere } from "./useExploreResultsAnywhere";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
const device = vi.hoisted(() => ({
  resolver: undefined as OfflinePackageResolver | undefined,
  isStored: async (_packageId: string) => false,
}));
/** Areas that another window has downloaded, which this one does not know of until it looks again. */
const elsewhere = vi.hoisted(() => ({
  areas: undefined as ReturnType<typeof downloadedAreas> | undefined,
}));
vi.mock("@/lib/offlineAreas/runtime", () => ({
  ensureOfflinePackageRuntime: async () => device.resolver,
  refreshOfflinePackageRuntime: async () => {
    Object.assign(device, elsewhere.areas);
    elsewhere.areas = undefined;
  },
}));
vi.mock("@/lib/offlineAreas/packageStorage", () => ({
  createOfflinePackageStorage: () => ({
    get: async (id: string) => ((await device.isStored(id)) ? { status: "ready" } : undefined),
  }),
}));

const VIEW = { west: 13.38, south: 52.51, east: 13.41, north: 52.53 };
const BERLIN: DownloadedArea = {
  id: "berlin",
  bbox: VIEW,
  layers: {
    poi: [
      {
        id: 11,
        tags: { name: "Adler-Apotheke", class: "pharmacy", subclass: "pharmacy" },
        at: [13.395, 52.52],
      },
      {
        id: 21,
        tags: { name: "Rathaus", class: "railway", subclass: "subway" },
        at: [13.396, 52.52],
      },
    ],
  },
};
const ONLINE = { id: "osm:node/9", name: "Online-Apotheke", coordinates: [13.4, 52.52] };
const answer = async (path: string) =>
  path.includes("transit") ? { data: [], attributions: [] } : { results: [ONLINE], partial: false };
const get = vi.spyOn(apiClient, "get");

function download(areas: DownloadedArea[]) {
  Object.assign(device, downloadedAreas(areas));
}
function damage() {
  if (device.resolver)
    device.resolver.openReader = () => Promise.reject(new Error("The archive is damaged"));
}
function connection(online: boolean) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
  act(() => {
    window.dispatchEvent(new Event(online ? "online" : "offline"));
    onlineManager.setOnline(online);
  });
}
function search(category: string, bbox = VIEW) {
  useCategorySearchStore.getState().setActiveCategory(category);
  useCategorySearchStore.getState().setSearchBbox(bbox);
}
function explore() {
  const { result } = renderHook(useExploreResultsAnywhere, { wrapper: createQueryWrapper() });
  const names = () => result.current.filtered?.map(({ name }) => name);
  return { result, names };
}

beforeEach(() => {
  download([BERLIN]);
  get.mockReset().mockImplementation(answer as typeof apiClient.get);
});
afterEach(() => {
  act(() => useCategorySearchStore.getState().clearCategory());
  cleanup();
  connection(true);
});

it("lists the places of the downloaded areas until the connection returns", async () => {
  connection(false);
  search("pharmacies");
  const { result, names } = explore();
  expect(result.current).toMatchObject({ isLoading: true, device: "searching" });
  await waitFor(() => expect(names()).toEqual(["Adler-Apotheke"]));
  expect(result.current).toMatchObject({ isLoading: false, device: "ready", total: 1 });
  expect(get).not.toHaveBeenCalled();

  connection(true);
  await waitFor(() => expect(names()).toEqual(["Online-Apotheke"]));
  expect(result.current.device).toBeUndefined();
});

it("keeps what the server already found when the connection goes", async () => {
  search("pharmacies");
  const { result, names } = explore();
  await waitFor(() => expect(names()).toEqual(["Online-Apotheke"]));
  connection(false);
  expect(names()).toEqual(["Online-Apotheke"]);
  expect(result.current.device).toBeUndefined();
});

it.each([
  ["pharmacies", { results: [], partial: true }, "Adler-Apotheke"],
  ["transit", { data: [], attributions: [], freshness: { isPartial: true } }, "Rathaus"],
])(
  "does not take an empty list whose sources failed for an answer: %s",
  async (category, empty, name) => {
    get.mockResolvedValue(empty);
    search(category);
    const { result, names } = explore();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.device).toBeUndefined();

    connection(false);
    await waitFor(() => expect(names()).toEqual([name]));
    connection(true);
    await act(async () => {});
    expect(names()).toEqual([name]);
  },
);

it("forgets the places of an area that goes, also while they are still being read", async () => {
  connection(false);
  search("pharmacies");
  const { result, names } = explore();
  await waitFor(() => expect(names()).toEqual(["Adler-Apotheke"]));
  const goes = () => {
    device.isStored = async () => false;
    act(() => void window.dispatchEvent(new Event("focus")));
  };
  goes();
  await waitFor(() => expect(result.current.device).toBe("no-areas"));

  download([BERLIN]);
  const { resolver } = device;
  let finish = () => {};
  const reading = new Promise<void>((resolve) => {
    finish = resolve;
  });
  if (resolver) {
    const open = resolver.openReader.bind(resolver);
    resolver.openReader = async (id) => {
      await reading;
      return open(id);
    };
  }
  act(() => void window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(result.current.device).toBe("searching"));
  goes();
  await waitFor(() => expect(result.current.device).toBe("no-areas"));
  await act(async () => finish());
  expect(result.current.device).toBe("no-areas");
});

it("finds the first area once another window has downloaded it", async () => {
  Object.assign(device, { resolver: undefined, isStored: async () => false });
  connection(false);
  search("pharmacies");
  const { result, names } = explore();
  await waitFor(() => expect(result.current.device).toBe("no-areas"));

  elsewhere.areas = downloadedAreas([BERLIN]);
  act(() => void window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(names()).toEqual(["Adler-Apotheke"]));
});

it("lists stops as places, without the stops of the server", async () => {
  connection(false);
  search("transit");
  const { result, names } = explore();
  await waitFor(() => expect(names()).toEqual(["Rathaus"]));
  expect(result.current.isTransitCategory).toBe(false);
  expect(result.current.filtered?.[0]?.categoryLabel).toBe("transit.subway");
});

describe("while the server does not answer", () => {
  let respond: (response: unknown) => void;
  let refuse: (error: unknown) => void;
  async function standIn() {
    get.mockRejectedValue(new TypeError("Failed to fetch"));
    search("pharmacies");
    const shown = explore();
    await waitFor(() => expect(shown.names()).toEqual(["Adler-Apotheke"]), { timeout: 8_000 });
    expect(shown.result.current).toMatchObject({ isError: false, device: "ready" });

    get.mockReturnValue(
      new Promise((resolve, reject) => {
        respond = resolve;
        refuse = reject;
      }),
    );
    act(() => void shown.result.current.refetch());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
    expect(shown.names()).toEqual(["Adler-Apotheke"]);
    return shown;
  }

  it("stands in, also for a list that opens while the server is asked again", async () => {
    const { names } = await standIn();
    const opened = explore();
    expect(opened.result.current.device).toBeDefined();
    await waitFor(() => expect(opened.names()).toEqual(["Adler-Apotheke"]));

    // Its data sources failed, so this is not the answer yet.
    await act(async () => respond({ results: [], partial: true }));
    expect(names()).toEqual(["Adler-Apotheke"]);
  }, 15_000);

  it("gives way to the places of the server", async () => {
    const { result, names } = await standIn();
    await act(async () => respond({ results: [ONLINE], partial: false }));
    await waitFor(() => expect(names()).toEqual(["Online-Apotheke"]));
    expect(result.current.device).toBeUndefined();
  }, 15_000);

  it("gives way to an error that is an answer", async () => {
    const { result } = await standIn();
    await act(async () => refuse(new ApiClientError(422, { code: "AREA_TOO_LARGE" }, null)));
    await waitFor(() => expect(result.current.device).toBeUndefined());
    expect(result.current.isError).toBe(true);
  }, 15_000);
});

it.each([
  ["there is no area", () => download([])],
  ["the area cannot be read", () => damage()],
])(
  "leaves the failure of the server alone when %s",
  async (_reason, prepare) => {
    prepare();
    get.mockRejectedValue(new TypeError("Failed to fetch"));
    search("pharmacies");
    const { result } = explore();
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 8_000 });
    await waitFor(() => expect(result.current.device).toBeUndefined());
    expect(result.current.isError).toBe(true);
  },
  15_000,
);

it.each([
  ["no-areas", "pharmacies", VIEW, () => download([])],
  ["not-covered", "pharmacies", { west: 9, south: 53, east: 9.1, north: 53.1 }, undefined],
  ["not-on-maps", "beaches", VIEW, undefined],
  ["unreadable", "pharmacies", VIEW, () => damage()],
] as const)(
  "says without a connection why it cannot look: %s",
  async (status, category, bbox, prepare) => {
    prepare?.();
    connection(false);
    search(category, bbox);
    const { result } = explore();
    await waitFor(() => expect(result.current.device).toBe(status));
    expect(result.current).toMatchObject({ isLoading: false, isError: false, filtered: undefined });
  },
);
