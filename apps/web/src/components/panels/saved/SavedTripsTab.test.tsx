import {
  encodeJourneyIntent,
  journeyDraft,
  PANEL,
  useDirectionsStore,
  useSidebarStore,
} from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import { SavedTripsTab } from "./SavedTripsTab";
import { TripDialog } from "./TripDialog";

const intent = {
  version: 2 as const,
  mode: "driving" as const,
  avoidHighways: true,
  avoidFerries: false,
  avoidTolls: false,
  waypoints: [
    { lat: 52, lng: 13, label: "Start" },
    { lat: 53, lng: 14, label: "End" },
  ],
};
const mutate = vi.fn();
const available = { id: "private-id", name: "Private name", intent };
const hidden = { id: "future-id", state: "unsupported" };
const tripData = vi.fn<() => unknown>(() => ({ journeys: [available] }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSavedJourneys: () => ({ data: tripData() }),
  useSaveJourney: () => ({ mutate }),
}));

it("opens only the journey inputs in Directions and keeps trip metadata out of the share", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SavedTripsTab />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByText("Private name"));
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.DIRECTIONS);
  expect(encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()))).toEqual(intent);
});

it("explains occupied quota and requires confirmation for an unavailable trip without a preview", () => {
  tripData.mockReturnValue({
    journeys: [],
    unavailable: [hidden, { id: "corrupt-id", state: "unreadable" }],
    totalCount: 2,
  });
  const view = () => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SavedTripsTab />
    </NextIntlClientProvider>
  );
  const { rerender } = render(view());
  expect(screen.getByText(/2 of 500/)).toBeInTheDocument();
  expect(screen.getByText(/update/i)).toBeInTheDocument();
  expect(screen.getByText(/cannot be read/i)).toBeInTheDocument();
  expect(screen.queryByText(/future-id|corrupt-id|Private name/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Rename/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Delete trip 1/ }));
  expect(mutate).not.toHaveBeenCalled();
  expect(within(screen.getByRole("dialog")).queryByRole("textbox")).not.toBeInTheDocument();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete trip" }));
  expect(mutate).toHaveBeenCalledWith(hidden, expect.anything());
  tripData.mockReturnValue({
    journeys: [{ ...available, id: hidden.id }],
    unavailable: [],
    totalCount: 1,
  });
  rerender(view());
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("requires a typed trip title and previews the selected points without copying the draft", () => {
  mutate.mockClear();
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <TripDialog action={{ kind: "save", intent }} onClose={() => {}} />
    </NextIntlClientProvider>,
  );
  const name = screen.getByRole("textbox");
  expect(name).toHaveValue("");
  const save = screen.getByRole("button", { name: "Save trip" });
  expect(save).toBeDisabled();
  expect(screen.getByText(/53.000000,14.000000/)).toBeInTheDocument();
  fireEvent.change(name, { target: { value: "Meet here" } });
  fireEvent.click(save);
  expect(mutate).toHaveBeenCalledWith({ name: "Meet here", intent }, expect.anything());
});
