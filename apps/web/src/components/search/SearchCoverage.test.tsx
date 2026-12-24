import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";
import messages from "../../../../../packages/i18n/locales/en.json";
import { SearchCoverage } from "./SearchCoverage";

const fixture = vi.hoisted(() => ({
  get: vi.fn(),
  info: {} as Record<string, unknown>,
  offered: true,
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  apiClient: { get: fixture.get },
  useCapabilities: () => ({
    data: { features: { search: fixture.info } },
    offers: () => fixture.offered,
  }),
}));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => new Map(),
}));
const select = vi.fn();

function component(query: string) {
  return (
    <NextIntlClientProvider messages={messages} locale="en" timeZone="UTC">
      <SearchCoverage query={query} onSelect={select} />
    </NextIntlClientProvider>
  );
}
beforeEach(() => {
  fixture.info = { tachyon: true, countries: ["DE"], towns: true, online: "overpass.ch" };
  fixture.offered = true;
  fixture.get.mockReset();
  select.mockReset();
});

it("shows verified address and town coverage, sending only the typed text on explicit action", async () => {
  const row = {
    label: "Paris, France",
    id: "osm:relation/1",
    type: "region",
    coordinates: [2, 48],
  };
  fixture.get.mockResolvedValue([row]);
  const view = render(component("Paris"));
  expect(screen.getByText(/Germany · Towns worldwide/)).toBeVisible();
  expect(fixture.get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Search online once with overpass.ch/ }));
  expect(fixture.get).toHaveBeenCalledWith(
    expect.stringContaining("/geocode"),
    { q: "Paris", lang: "en", online: "overpass.ch" },
    { signal: expect.anything() },
  );
  fireEvent.click(await screen.findByText(row.label));
  expect(select).toHaveBeenCalledWith(row);
  view.rerender(component("Rome"));
  expect(screen.queryByText(row.label)).toBeNull();
  expect(fixture.get).toHaveBeenCalledTimes(1);
});

it("cancels the outstanding request when typing resumes and removes unapproved actions", async () => {
  fixture.get.mockReturnValue(new Promise(() => {}));
  const view = render(component("Paris"));
  fireEvent.click(screen.getByRole("button"));
  const signal = fixture.get.mock.calls[0]?.[2].signal;
  fixture.info = { tachyon: true };
  view.rerender(component("Rome"));
  await waitFor(() => expect(signal.aborted).toBe(true));
  expect(screen.getByText(/coverage unknown/)).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it.each(["Tokyo", "Eiffelturm"])(
  "makes the regional limit explicit for %s without sending the query",
  (query) => {
    fixture.info = { tachyon: true, countries: ["DE"], towns: false, online: "overpass.ch" };
    render(component(query));
    expect(screen.getByText(/Tachyon addresses in Germany/)).toBeVisible();
    expect(screen.getByText(/Places outside the listed regions may be missing/)).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Search online once with overpass.ch/ }),
    ).toBeVisible();
    expect(fixture.get).not.toHaveBeenCalled();
  },
);

it("says that the server has no address search, unless it can search online", () => {
  fixture.offered = false;
  fixture.info = { tachyon: true, countries: ["DE"] };
  const view = render(component("Paris"));
  expect(screen.getByText("This server currently offers no address search.")).toBeVisible();

  fixture.info = { tachyon: true, countries: ["DE"], online: "overpass.ch" };
  view.rerender(component("Rome"));
  expect(screen.queryByText("This server currently offers no address search.")).toBeNull();
  expect(screen.getByRole("button", { name: /Search online once/ })).toBeVisible();
});
