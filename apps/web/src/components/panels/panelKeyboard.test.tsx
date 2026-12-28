import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import {
  createPlace,
  PANEL,
  useMapClickStore,
  useNavigationStore,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen, userEvent } from "@/test";

vi.mock("@mui/material/useMediaQuery", () => ({ default: () => false }));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ getAll: () => [], getWithPanel: () => [] }),
}));

/** A panel with a view of its own that opens in place of the panel's content. */
function Panel({ name }: { name: string }) {
  const [open, setOpen] = useState(false);
  if (open)
    return <PanelDetailHeader onBack={() => setOpen(false)}>{`${name} view`}</PanelDetailHeader>;
  return (
    <button type="button" onClick={() => setOpen(true)}>
      {`Open ${name} view`}
    </button>
  );
}
vi.mock("./panel-map", () => ({
  SIDEBAR_PANELS: {
    category: {
      component: () => (
        <>
          <button type="button" onClick={openCard}>
            Result
          </button>
          <Panel name="list" />
        </>
      ),
    },
  },
  DETAIL_PANELS: { "place-card": () => <Panel name="card" /> },
}));

import { useGlobalKeybindings } from "@/components/command-palette/useGlobalKeybindings";
import { PanelHost } from "./PanelHost";
import { PanelDetailHeader } from "./shared/PanelDetailHeader";

const place = createPlace({
  primaryScheme: "style-poi",
  ids: { "style-poi": "1" },
  name: "Café",
  address: "Café",
  coordinates: [6.08, 50.78],
});

function openCard() {
  usePlaceStore.getState().setSelectedPlace(place);
  useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
}

function Page() {
  useGlobalKeybindings({ commands: [], isShortcutsDialogOpen: false });
  return (
    <>
      <PanelHost />
      <button type="button">Map</button>
    </>
  );
}

const button = (name: string) => screen.getByRole("button", { name });
const card = () => screen.queryByRole("region", { name: /detailsPanelAriaLabel/ });
const list = () => screen.queryByRole("region", { name: /categor/i });

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  useSidebarStore.getState().openSidebar(PANEL.CATEGORY);
});

afterEach(() => {
  act(() => {
    useSidebarStore.getState().closeAll();
    usePlaceStore.getState().setSelectedPlace(null);
    useMeasurementStore.getState().deactivate();
    useMapClickStore.getState().setClickedLngLat(null);
    useNavigationStore.setState({ status: "idle" });
  });
  vi.unstubAllGlobals();
});

it("moves the focus into the card beside a list and back to the row that opened it", async () => {
  const user = userEvent.setup();
  render(<Page />);
  act(() => button("Result").focus());
  await user.keyboard("{Enter}");
  expect(card()).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(card()).toBeNull();
  expect(usePlaceStore.getState().selectedPlace).toBeNull();
  expect(button("Result")).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(list()).toBeNull();
});

it.each([
  ["where the focus is", () => {}],
  ["in the side panel", () => list()?.focus()],
  ["on the map", () => button("Map").focus()],
])("takes one step back with each Escape pressed %s", async (_, moveFocus) => {
  const user = userEvent.setup();
  render(<Page />);
  await user.click(button("Open list view"));
  act(openCard);
  await user.click(button("Open card view"));
  const steps: string[] = [];
  for (let step = 0; step < 4; step++) {
    act(moveFocus);
    await user.keyboard("{Escape}");
    const shown = [
      list() && (screen.queryByText("list view") ? "list view" : "list"),
      card() && (screen.queryByText("card view") ? "card view" : "card"),
    ];
    steps.push(shown.filter(Boolean).join(" + "));
  }
  expect(steps).toEqual(["list view + card", "list view", "list", ""]);
});

it("closes the card of a clicked point before the panel behind it", async () => {
  const user = userEvent.setup();
  render(<Page />);
  act(() => useMapClickStore.getState().setClickedLngLat([8, 50]));
  await user.keyboard("{Escape}");
  expect(useMapClickStore.getState().clickedLngLat).toBeNull();
  expect(list()).not.toBeNull();
});

it("closes a panel with Escape on a tablet with a keyboard", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const user = userEvent.setup();
  render(<Page />);
  await user.keyboard("{Escape}");
  expect(list()).toBeNull();
});

it("leaves the key to a running map tool, except while the user types", async () => {
  const user = userEvent.setup();
  render(
    <>
      <Page />
      <input aria-label="Search" />
    </>,
  );
  act(() => useMeasurementStore.getState().activate());
  await user.keyboard("{Escape}");
  expect(list()).not.toBeNull();
  await user.click(screen.getByLabelText("Search"));
  await user.keyboard("{Escape}");
  expect(list()).toBeNull();
});

it("keeps the panel that navigation hides", async () => {
  const user = userEvent.setup();
  useNavigationStore.setState({ status: "navigating" });
  render(<Page />);
  await user.keyboard("{Escape}");
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.CATEGORY);
});
