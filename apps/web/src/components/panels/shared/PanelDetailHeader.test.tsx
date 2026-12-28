import Box from "@mui/material/Box";
import { HISTORY_STATE_KEY } from "@openmapx/core/storage-keys";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { StrictMode, useState } from "react";
import { beforeEach, expect, it } from "vitest";
import { settleHistory } from "@/test/history";
import { PanelScrollContext, usePanelScroll } from "../panelScroll";
import { PanelDetailHeader } from "./PanelDetailHeader";

type View = "list" | "departures" | "trip";

/** A panel whose views take each other's place, as those of a stop do. */
function Panel() {
  const [view, setView] = useState<View>("list");
  if (view === "list")
    return (
      <button type="button" onClick={() => setView("departures")}>
        All departures
      </button>
    );
  if (view === "departures")
    return (
      <>
        <PanelDetailHeader key="departures" onBack={() => setView("list")}>
          Departures
        </PanelDetailHeader>
        <button type="button" onClick={() => setView("trip")}>
          M1
        </button>
      </>
    );
  return (
    <PanelDetailHeader key="trip" onBack={() => setView("departures")}>
      Trip
    </PanelDetailHeader>
  );
}

function Shell() {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const scroll = usePanelScroll(el);
  return (
    <Box ref={setEl} role="region" aria-label="Stop" tabIndex={-1}>
      <PanelScrollContext.Provider value={scroll}>
        <Panel />
      </PanelScrollContext.Provider>
    </Box>
  );
}

const panel = () => screen.getByRole("region", { name: "Stop" });
const pressed = (name: string) => {
  const button = screen.getByRole("button", { name });
  act(() => button.focus());
  fireEvent.click(button);
};
const systemBack = async () => {
  window.history.back();
  await act(settleHistory);
};

beforeEach(() => {
  render(
    <StrictMode>
      <NextIntlClientProvider locale="en" messages={en}>
        <input aria-label="Search" />
        <Shell />
      </NextIntlClientProvider>
    </StrictMode>,
  );
});

it("leaves one detail view after the other with the system Back", async () => {
  pressed("All departures");
  pressed("M1");
  expect(screen.getByText("Trip")).toBeVisible();

  await systemBack();
  expect(screen.getByText("Departures")).toBeVisible();
  await systemBack();
  expect(screen.getByRole("button", { name: "All departures" })).toBeVisible();
});

it("uses the entry of a view that was left with its own button again", async () => {
  const depth = () => window.history.state[HISTORY_STATE_KEY].depth;
  pressed("All departures");
  const first = depth();
  pressed("Back");
  for (let i = 0; i < 3; i++) {
    pressed("All departures");
    pressed("Back");
  }
  pressed("All departures");
  expect(depth()).toBe(first);

  await systemBack();
  expect(screen.getByRole("button", { name: "All departures" })).toBeVisible();
});

it("moves the keyboard to the way back, and to the panel once the view is left", () => {
  pressed("All departures");
  expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
  pressed("M1");
  expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
  pressed("Back");
  expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
  pressed("Back");
  expect(panel()).toHaveFocus();
});

it("shows each view from its top and returns to where its opener was scrolled to", async () => {
  const scrollTo = (top: number) => fireEvent.scroll(panel(), { target: { scrollTop: top } });
  scrollTo(430);
  pressed("All departures");
  expect(panel().scrollTop).toBe(0);
  scrollTo(120);
  pressed("M1");
  expect(panel().scrollTop).toBe(0);
  scrollTo(60);

  pressed("Back");
  await waitFor(() => expect(panel().scrollTop).toBe(120));
  // A browser tells of every move, also of one a script made.
  fireEvent.scroll(panel());
  await systemBack();
  await waitFor(() => expect(panel().scrollTop).toBe(430));
});

it("leaves the keyboard in a field outside the panel", () => {
  const search = screen.getByRole("textbox", { name: "Search" });
  act(() => search.focus());
  fireEvent.click(screen.getByRole("button", { name: "All departures" }));
  expect(search).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(search).toHaveFocus();
});
