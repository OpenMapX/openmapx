import {
  encodeJourneyIntent,
  journeyDraft,
  PANEL,
  useDirectionsStore,
  useSidebarStore,
} from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import { SavedTripsTab } from "./SavedTripsTab";

const intent = {
  version: 2,
  mode: "driving",
  avoidHighways: true,
  avoidFerries: false,
  avoidTolls: false,
  waypoints: [
    { lat: 52, lng: 13, label: "Start" },
    { lat: 53, lng: 14, label: "End" },
  ],
};
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSavedJourneys: () => ({ data: [{ id: "private-id", name: "Private name", intent }] }),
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
