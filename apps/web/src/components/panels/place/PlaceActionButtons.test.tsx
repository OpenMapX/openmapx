import type { Place } from "@openmapx/core";
import {
  encodeJourneyIntent,
  journeyDraft,
  useDirectionsStore,
  useSidebarStore,
  writeJourneyParams,
} from "@openmapx/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { shareCurrentUrl } from "@/lib/deepLink";
import { savedPlaceToPlace } from "@/lib/openSavedPlace";
import { createQueryWrapper } from "@/test/query";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useSession: () => ({ data: null }),
    useIsSaved: () => ({ data: [] }),
  };
});
vi.mock("@/components/auth/AuthDialog", () => ({
  AuthDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="auth-dialog" /> : null),
}));
vi.mock("@/components/panels/saved/SavePlaceDialog", () => ({
  SavePlaceDialog: () => null,
}));
const share = vi.fn<typeof shareCurrentUrl>(async () => "copied");
vi.mock("@/lib/deepLink", () => ({
  shareCurrentUrl: (...args: Parameters<typeof shareCurrentUrl>) => share(...args),
}));

import { PlaceActionButtons } from "./PlaceActionButtons";

const place = {
  id: "osm:node:1",
  name: "Aachen",
  coordinates: [6.08, 50.77],
  category: "city",
} as Place;

beforeEach(() => {
  share.mockClear();
  useDirectionsStore.getState().close();
  useSidebarStore.getState().closeSidebar();
});

describe("PlaceActionButtons keyboard actions", () => {
  it("offers four native buttons and opens sign-in from Save with Space", async () => {
    const user = userEvent.setup();
    render(<PlaceActionButtons place={place} />, { wrapper: createQueryWrapper() });
    expect(screen.getAllByRole("button")).toHaveLength(4);
    const save = screen.getByRole("button", { name: "place.savePlace" });
    save.focus();
    await user.keyboard(" ");
    expect(screen.getByTestId("auth-dialog")).toBeDefined();
  });

  it("keeps a private label out of both links when a saved card has no public name", async () => {
    const saved = savedPlaceToPlace({
      id: "row",
      placeId: "osm:node/42",
      label: "Private office",
      name: "",
      address: null,
      icon: null,
      lat: 50,
      lng: 6,
    });
    useDirectionsStore.getState().setWaypoint(0, [5, 50], "Start");
    render(<PlaceActionButtons place={saved} />, { wrapper: createQueryWrapper() });
    await userEvent.setup().click(screen.getByRole("button", { name: "place.directions" }));
    const draft = journeyDraft(useDirectionsStore.getState());
    expect(encodeJourneyIntent(draft)?.waypoints.at(-1)).toMatchObject({
      label: "50.000000,6.000000",
      place: { placeId: "osm:node/42" },
    });
    const params = new URLSearchParams();
    writeJourneyParams(params, draft);
    expect(params.getAll("waypoint").at(-1)).toBe("50,6,50.000000,6.000000");
  });

  it("keeps the original selected point through replanning with a separate entrance", async () => {
    const store = useDirectionsStore.getState();
    store.setWaypoint(0, [5, 50], "Start");
    render(<PlaceActionButtons place={{ ...place, routingEntrance: [6.0801, 50.77] }} />, {
      wrapper: createQueryWrapper(),
    });
    await userEvent.setup().click(screen.getByRole("button", { name: "place.directions" }));
    store.setMode("cycling");
    expect(
      encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()))?.waypoints.at(-1),
    ).toMatchObject({
      lat: 50.77,
      lng: 6.08,
      place: { placeId: "osm:node:1", routingEntrance: [6.0801, 50.77] },
    });
  });
  it("activates Directions and Share from the keyboard", async () => {
    const user = userEvent.setup();
    render(<PlaceActionButtons place={place} />, { wrapper: createQueryWrapper() });
    screen.getByRole("button", { name: "place.directions" }).focus();
    await user.keyboard("{Enter}");
    expect(useDirectionsStore.getState().waypoints.at(-1)?.label).toBe("Aachen");
    screen.getByRole("button", { name: "place.share" }).focus();
    await user.keyboard(" ");
    expect(share).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("place.linkCopied")).toBeDefined();

    share.mockResolvedValueOnce("unavailable");
    await user.keyboard(" ");
    expect(await screen.findByText("mapContextMenu.shareFailed")).toBeDefined();
  });
});
