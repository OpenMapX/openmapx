import { ApiClientError, type ImportPlacesInput } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParsedImport, ParseOptions } from "@/lib/savedPlacesImport/types";
import { nth } from "@/test";

const state = vi.hoisted(() => ({
  parse: vi.fn(),
  resolve: vi.fn(),
  mutate: vi.fn(),
  finish: vi.fn(),
  select: vi.fn(),
  credits: vi.fn(),
}));
vi.mock("@/lib/savedPlacesImport", () => ({ parseImportFiles: state.parse }));
vi.mock("@/lib/savedPlacesImport/resolve", () => ({ resolveImportPlaces: state.resolve }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSavedLists: () => ({
    data: [
      { id: "fav", name: "$favorites" },
      { id: "trip", name: "Trip" },
    ],
  }),
  useImportPlaces: () => ({
    runBatches: (run: (send: typeof state.mutate) => Promise<void>) =>
      run(state.mutate).finally(state.finish),
  }),
  useSavedPlacesStore: (selector: (store: unknown) => unknown) =>
    selector({ selectList: state.select }),
}));
vi.mock("@/components/ui/AttributionStrip", () => ({
  AttributionStrip: (props: unknown) => {
    state.credits(props);
    return <div>Geocoder credit</div>;
  },
}));

import { ImportPlacesDialog } from "./ImportPlacesDialog";

const files = [new File(["file"], "Trip.csv")];
const parsed = (): ParsedImport => ({
  lists: [
    {
      name: "Trip",
      source: "Trip.csv",
      places: [
        { name: "Exact", lat: 52, lng: 13, status: "exact" },
        { name: "Approx", lat: 53, lng: 14, status: "approximate" },
        { name: "Missing", status: "unresolved" },
      ],
    },
  ],
  errors: [{ file: "empty.gpx", code: "empty" }],
  skippedLists: ["Search saves", "Empty list"],
});
function mount(targetListId?: string, inputFiles: readonly File[] = files) {
  const close = vi.fn();
  const rendered = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <ImportPlacesDialog files={inputFiles} targetListId={targetListId} onClose={close} />
    </NextIntlClientProvider>,
  );
  return { close, ...rendered };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.parse.mockResolvedValue(parsed());
  state.resolve.mockImplementation(async (lists) => lists);
  state.mutate.mockResolvedValue({
    listId: "created",
    name: "Trip",
    imported: 1,
    skippedDuplicates: 0,
  });
});
describe("import dialog", () => {
  it("reviews errors and unresolved names, excludes approximate places by default, imports and selects on finish", async () => {
    const { close } = mount();
    await screen.findByDisplayValue("Trip");
    expect(screen.getByRole("combobox")).toHaveTextContent("New list");
    expect(screen.getByText(/empty.gpx/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Include approximate/)).not.toBeChecked();
    fireEvent.click(screen.getByText(/Not found/));
    expect(within(screen.getByRole("list")).getByRole("listitem")).toHaveTextContent("Missing");
    expect(screen.getByRole("list")).toHaveStyle({ listStyleType: "disc" });
    fireEvent.change(screen.getByLabelText("List name"), { target: { value: "Holiday" } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await screen.findByText(/Imported 1/);
    expect(screen.queryByText(/empty.gpx/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Skipped 2 saved lists/)).not.toBeInTheDocument();
    expect(state.mutate).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      target: { name: "Holiday" },
      places: [{ name: "Exact", lat: 52, lng: 13 }],
    });
    expect(state.select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(state.select).toHaveBeenCalledWith("created");
    expect(close).toHaveBeenCalled();
  });
  it("says how many rows of a file it leaves out", async () => {
    const [list] = parsed().lists;
    state.parse.mockResolvedValue({
      ...parsed(),
      lists: [
        { ...list, skippedRows: 2 },
        { ...list, name: "Whole", source: "Whole.csv" },
      ],
    });
    mount();
    await screen.findByDisplayValue("Trip");
    expect(screen.getAllByText(/without usable coordinates/)).toHaveLength(1);
    expect(screen.getByText("2 rows without usable coordinates are left out.")).toBeInTheDocument();
  });
  it("never offers or resolves Search saves from a real parsed Takeout archive", async () => {
    const { parseImportFiles } =
      await vi.importActual<typeof import("@/lib/savedPlacesImport")>("@/lib/savedPlacesImport");
    state.parse.mockImplementation((input, options) =>
      parseImportFiles(input as readonly File[], options as ParseOptions | undefined),
    );
    const input = new File(
      [
        zipSync({
          "Takeout/Saved/Mixed.csv": strToU8(
            "Title,URL\nSynthetic Cafe,https://google.com/maps/place/Cafe/data=!3d52!4d13\nSynthetic Film,https://www.google.com",
          ),
          "Takeout/Saved/Search.csv": strToU8("Title,URL\nOther Film,https://www.google.com"),
          "Takeout/Saved/Empty.csv": strToU8("Title,Note,URL,Tags,Comment\n,,,,"),
        }),
      ],
      "takeout.zip",
    );
    mount(undefined, [input]);
    await screen.findByDisplayValue("Mixed");
    expect(screen.getAllByLabelText("List name")).toHaveLength(1);
    expect(
      screen.getByText("Skipped 2 saved lists without places: Search, Empty"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Not found/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(nth(state.resolve.mock.calls, 0)[0]).toEqual([
      expect.objectContaining({ places: [expect.objectContaining({ name: "Synthetic Cafe" })] }),
    ]);
  });
  it("shows one neutral skipped-lists note alongside real warnings during review", async () => {
    mount();
    await screen.findByDisplayValue("Trip");
    expect(
      screen
        .getByText("Skipped 2 saved lists without places: Search saves, Empty list")
        .closest("[role=alert]"),
    ).toBeNull();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("empty.gpx: No places found.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Tracks and routes");
  });
  it("explains how to export Saved when Takeout contains no saved lists", async () => {
    state.parse.mockResolvedValue({
      lists: [],
      errors: [{ file: "takeout.zip", code: "takeoutNoSaved" }],
      skippedLists: [],
    });
    mount();
    expect(await screen.findByRole("alert")).toHaveTextContent("include the “Saved” product");
    expect(screen.getByRole("alert")).toHaveTextContent("“Maps (your places)” is optional");
    expect(screen.queryByLabelText("List name")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
  });
  it("preselects the detail list and lets users include approximate places", async () => {
    mount("trip");
    await screen.findByDisplayValue("Trip");
    fireEvent.click(screen.getByLabelText(/Include approximate/));
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalled());
    expect(nth(state.mutate.mock.calls, 0)[0]).toMatchObject({
      target: { listId: "trip" },
      places: [
        expect.objectContaining({ name: "Exact" }),
        expect.objectContaining({ name: "Approx" }),
      ],
    });
  });
  it("defaults recognized saved lists to an existing system list", async () => {
    const input = parsed();
    nth(input.lists, 0).systemList = "$favorites";
    state.parse.mockResolvedValue(input);
    mount();
    await screen.findByDisplayValue("Trip");
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(state.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ target: { listId: "fav" } }),
      ),
    );
  });
  it("chunks more than 2000 places into the created list", async () => {
    const input = parsed();
    nth(input.lists, 0).places = Array.from({ length: 2001 }, (_, i) => ({
      name: `Place ${i}`,
      lat: 52,
      lng: 13,
      status: "exact",
    }));
    state.parse.mockResolvedValue(input);
    mount();
    await screen.findByDisplayValue("Trip");
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(state.finish).toHaveBeenCalledTimes(1));
    expect((nth(state.mutate.mock.calls, 0)[0] as ImportPlacesInput).places).toHaveLength(2000);
    expect(nth(state.mutate.mock.calls, 1)[0]).toMatchObject({
      target: { listId: "created" },
      places: [{ name: "Place 2000", lat: 52, lng: 13 }],
    });
  });
  it("keeps every note and stays inside the request byte limit with fewer than 2000 places", async () => {
    const input = parsed();
    const note = '東"\\'.repeat(650);
    const places = Array.from({ length: 1900 }, (_, i) => ({
      name: `Place ${i}`,
      note,
      lat: 52,
      lng: 13,
      status: "exact" as const,
    }));
    nth(input.lists, 0).places = places;
    state.parse.mockResolvedValue(input);
    mount();
    await screen.findByDisplayValue("Trip");
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(2));
    const requests = state.mutate.mock.calls.map(([body]) => body as ImportPlacesInput);
    expect(requests[0]?.target).toEqual({ name: "Trip" });
    expect(requests[1]?.target).toEqual({ listId: "created" });
    for (const { target, places } of requests) {
      expect(
        new TextEncoder().encode(JSON.stringify({ target, places })).length,
      ).toBeLessThanOrEqual(8 * 1024 * 1024);
    }
    expect(requests.flatMap((request) => request.places.map((place) => place.name))).toEqual(
      places.map((place) => place.name),
    );
    expect(requests.every((request) => request.places.every((place) => place.note === note))).toBe(
      true,
    );
  });

  it("displays and sends only the frozen field credits being imported", async () => {
    const receipt = { sourceId: "test-source", name: "Test source" };
    const hidden = { sourceId: "hidden-name", name: "Unused geocoder name" };
    const input = parsed();
    const { places } = nth(input.lists, 0);
    places[0] = {
      ...nth(places, 0),
      status: "located",
      fieldContributors: { lat: [receipt], lng: [] },
      geocoder: {
        id: "osm:node:1",
        label: "Exact",
        coordinates: [13, 52],
        type: "poi",
        confidence: 1,
        contributors: [hidden],
      },
    };
    nth(places, 1).fieldContributors = { lat: [hidden] };
    state.parse.mockResolvedValue(input);
    mount();
    expect(await screen.findByText("Geocoder credit")).toBeInTheDocument();
    expect(state.credits).toHaveBeenLastCalledWith(
      expect.objectContaining({ attributions: [receipt] }),
    );
    fireEvent.click(screen.getByLabelText(/Include approximate/));
    expect(state.credits).toHaveBeenLastCalledWith(
      expect.objectContaining({ attributions: [receipt, hidden] }),
    );
    fireEvent.click(screen.getByLabelText(/Include approximate/));
    expect(state.credits).toHaveBeenLastCalledWith(
      expect.objectContaining({ attributions: [receipt] }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalled());
    expect(
      nth((nth(state.mutate.mock.calls, 0)[0] as ImportPlacesInput).places, 0).fieldContributors,
    ).toEqual({
      lat: [receipt],
      lng: [],
    });
  });
  it("preserves and displays validated credits imported from a file", async () => {
    const receipt = { sourceId: "file", name: "File publisher" };
    const input = parsed();
    const place = nth(nth(input.lists, 0).places, 0);
    place.fieldContributors = { name: [receipt], lat: [], lng: [] };
    state.parse.mockResolvedValue(input);
    mount();
    await screen.findByText("Geocoder credit");
    expect(state.credits).toHaveBeenLastCalledWith(
      expect.objectContaining({ attributions: [receipt] }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalled());
    expect(
      nth((nth(state.mutate.mock.calls, 0)[0] as ImportPlacesInput).places, 0).fieldContributors,
    ).toEqual(place.fieldContributors);
  });
  it("aborts parsing/lookup when unmounted", async () => {
    state.resolve.mockImplementation(() => new Promise(() => {}));
    const { unmount } = mount();
    await waitFor(() => expect(state.resolve).toHaveBeenCalled());
    const signal = (nth(state.resolve.mock.calls, 0)[1] as { signal: AbortSignal }).signal;
    unmount();
    expect(signal.aborted).toBe(true);
  });
  it("reports a partial import if a later chunk fails", async () => {
    const input = parsed();
    nth(input.lists, 0).places = Array.from({ length: 2001 }, (_, i) => ({
      name: `Place ${i}`,
      lat: 52,
      lng: 13,
      status: "exact",
    }));
    state.parse.mockResolvedValue(input);
    let calls = 0;
    state.mutate.mockImplementation(async () => {
      if (calls++ > 0) throw new Error("Failed");
      return { listId: "created", name: "Trip", imported: 2000, skippedDuplicates: 0 };
    });
    mount();
    await screen.findByDisplayValue("Trip");
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await screen.findByText(/Imported 2000/);
    expect(screen.getByText(/could not be imported/)).toBeInTheDocument();
    expect(state.finish).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(state.select).toHaveBeenCalledWith("created");
  });
  it("waits out a throttled chunk and resumes the same chunk", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let calls = 0;
      state.mutate.mockImplementation(async () => {
        if (calls++ === 0)
          throw new ApiClientError(429, { error: "Too many requests", retryAfter: 6 }, 6);
        return { listId: "created", name: "Trip", imported: 1, skippedDuplicates: 0 };
      });
      mount();
      await screen.findByDisplayValue("Trip");
      fireEvent.click(screen.getByRole("button", { name: "Import" }));
      await waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(6_000);
      await screen.findByText(/Imported 1/);
      expect(state.mutate).toHaveBeenCalledTimes(2);
      expect(nth(state.mutate.mock.calls, 1)[0]).toEqual(nth(state.mutate.mock.calls, 0)[0]);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
  it("explains an account limit and stops sending further lists", async () => {
    const input = parsed();
    input.lists.push({
      name: "Second",
      source: "Second.csv",
      places: [{ name: "Other", lat: 50, lng: 8, status: "exact" }],
    });
    state.parse.mockResolvedValue(input);
    state.mutate.mockRejectedValue(
      new ApiClientError(
        409,
        { error: "Accounts can save at most 50000 places", code: "SAVED_PLACE_LIMIT" },
        null,
      ),
    );
    mount();
    await screen.findByDisplayValue("Second");
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    const alerts = await screen.findAllByText(/Import stopped at the limit of 50,000 saved places/);
    expect(alerts).toHaveLength(2);
    expect(state.mutate).toHaveBeenCalledTimes(1);
  });
});

it("stops throttled retries and subsequent lists on teardown", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const input = parsed();
    input.lists.push({
      name: "Second",
      source: "Second.csv",
      places: [{ name: "Other", lat: 50, lng: 8, status: "exact" }],
    });
    state.parse.mockResolvedValue(input);
    state.mutate.mockRejectedValueOnce(new ApiClientError(429, { error: "Too many requests" }, 6));
    const view = mount();
    await screen.findByDisplayValue("Trip");
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(1));
    const { signal } = nth(state.mutate.mock.calls, 0)[0] as { signal: AbortSignal };
    view.unmount();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.finish).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
