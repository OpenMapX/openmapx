import { computePlusCode, type Place } from "@openmapx/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper } from "@/test/query";
import { MobileSheetContext } from "../sheet/sheetState";

vi.mock("next-intl", () => ({
  useTranslations: () => Object.assign((key: string) => key, { has: () => false }),
  useLocale: () => "en",
}));

// Keep signed-out place rendering independent of Better Auth's session fetch
// and delayed listener cleanup, which can outlive this file's jsdom environment.
// Mock at the shared hook so the real saved-place hooks use the same session.
const session = vi.hoisted(() => ({ data: null as { user: { id: string } } | null }));
vi.mock("../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({
    data: session.data,
    error: null,
    isPending: false,
    isRefetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@openmapx/mangrove-react", () => ({
  useReviewAggregate: () => ({ data: undefined, isLoading: false }),
}));

vi.mock("./PlacePhotoGallery", () => ({ PlacePhotoGallery: () => null }));
vi.mock("./PlaceHarborFacilities", () => ({
  PlaceHarborFacilities: () => <div data-testid="harbor-facilities" />,
}));
vi.mock("./PlaceLocalTime", () => ({
  PlaceLocalTime: () => <div data-testid="place-local-time" />,
}));

const airQualityProps = vi.fn();
vi.mock("./PlaceAirQuality", () => ({
  PlaceAirQuality: (props: Record<string, unknown>) => {
    airQualityProps(props);
    return <div data-testid="place-air-quality">air-quality-content</div>;
  },
}));

/** Captures exactly what the overview hands the contribution entry. */
const entryProps = vi.fn();
vi.mock("@/components/auth/AuthDialog", () => ({ AuthDialog: () => null }));
vi.mock("./contributions/OsmContributionEntry", () => ({
  OsmContributionEntry: (props: Record<string, unknown>) => {
    entryProps(props);
    return null;
  },
}));

class StubIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);

// Sections the overview loads on its own. The place has no tide station, marine
// forecast or crawled menu (204), no delivery platform serves it, and the
// current weather is still loading when a test looks.
const marineRequests: string[] = [];
const alertRequests: string[] = [];
const unmockedFetch = globalThis.fetch;
beforeEach(() => {
  marineRequests.length = 0;
  alertRequests.length = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (/\/(tides|marine)$/.test(pathname)) marineRequests.push(pathname);
    if (
      /^\/api\/integrations\/knowledge-[a-z-]+\/(tides|marine)$/.test(pathname) ||
      pathname === "/api/integrations/restaurants/menu"
    ) {
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/capabilities") {
      const alerts = { enabled: true, healthy: true, available: true, domains: ["map-overlay"] };
      return Response.json({
        services: { "overlay-weather-alerts": alerts },
        features: { osmContributions: false },
      });
    }
    if (pathname === "/api/integrations/overlay-weather-alerts/at") {
      alertRequests.push(pathname);
      return Response.json({ alerts: [] });
    }
    if (pathname === "/api/integrations/food-delivery/providers") {
      return Response.json({ providers: [] });
    }
    if (pathname.startsWith("/api/integrations/weather/")) return new Promise<Response>(() => {});
    return unmockedFetch(input, init);
  });
});

const { PlaceOverviewTab } = await import("./PlaceOverviewTab");
const { MutationErrorNotice } = await import("../../MutationErrorNotice");

/**
 * A place carrying exactly the kind of merged/enriched values that must never
 * reach an OpenStreetMap editor control.
 */
const ENRICHED = {
  id: "osm:node/12345",
  name: "Enriched Display Name",
  coordinates: [13.4, 52.5],
  primaryScheme: "osm",
  ids: { osm: "node/12345", wikidata: "Q42" },
  address: "Enriched Street 9, 10115 Berlin",
  website: "https://enriched.example",
  phone: "+49 30 000000",
  openingHours: { status: "open" },
  osmTags: { amenity: "cafe", name: "Different OSM Name", "addr:street": "Hauptstraße" },
  category: "cafe",
  description: "An enriched description from a knowledge provider.",
  countryCode: "de",
  airport: { isoRegion: "DE-BE" },
} as unknown as Place;

function renderOverview(place: Place) {
  return render(
    <PlaceOverviewTab
      place={place}
      isLoading={false}
      onNavigateToInfo={() => {}}
      onOpenDepartures={() => {}}
      onOpenLineDetail={() => {}}
    />,
    { wrapper: createQueryWrapper() },
  );
}

it.each([
  ["a business", { amenity: "cafe" }, 1],
  ["a town", { boundary: "administrative", admin_level: "8" }, 1],
  ["a state", { boundary: "administrative", admin_level: "4" }, 0],
  ["a country", { place: "country" }, 0],
])(
  "asks for the weather alerts at a point that stands for the place: %s",
  async (_, osmTags, asked) => {
    renderOverview({ ...ENRICHED, osmTags } as unknown as Place);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(alertRequests).toHaveLength(asked);
  },
);

it("credits only the two quick facts actually displayed in the overview", () => {
  const shown = { sourceId: "shown", name: "Shown fact supplier" };
  const hidden = { sourceId: "hidden", name: "Hidden fact supplier" };
  renderOverview({
    ...ENRICHED,
    description: undefined,
    facts: [
      { label: "Founded", value: "1900", contributors: [shown] },
      { label: "Height", value: "20m", contributors: [shown] },
      { label: "Architect", value: "Other", contributors: [hidden] },
    ],
  });
  expect(screen.getByText("Shown fact supplier")).toBeVisible();
  expect(screen.queryByText("Hidden fact supplier")).not.toBeInTheDocument();
});

describe("OSM contribution entry placement", () => {
  it("passes only the canonical OSM reference, never enriched place content", () => {
    entryProps.mockClear();
    renderOverview(ENRICHED);

    expect(entryProps).toHaveBeenCalled();
    const props = entryProps.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(props).toEqual({ osmId: "node/12345" });

    const serialized = JSON.stringify(props);
    for (const enriched of [
      "Enriched Display Name",
      "Enriched Street 9",
      "https://enriched.example",
      "+49 30 000000",
      "Different OSM Name",
      "Hauptstraße",
      "Q42",
      "enriched description",
    ]) {
      expect(serialized).not.toContain(enriched);
    }
  });

  it("passes undefined when the place has no OSM reference", () => {
    entryProps.mockClear();
    renderOverview({ ...ENRICHED, ids: {} } as unknown as Place);
    const props = entryProps.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(props.osmId).toBeUndefined();
  });

  it("waits for business conditions before looking up water data and reuses the answers", async () => {
    renderOverview(ENRICHED);
    const conditions = screen.getByRole("button", { name: "conditions" });
    expect(marineRequests).toEqual([]);
    fireEvent.click(conditions);
    await waitFor(() =>
      expect(marineRequests.some((path) => path.includes("knowledge-tides-ioc"))).toBe(true),
    );
    expect(marineRequests.filter((path) => path.endsWith("/marine"))).toHaveLength(1);
    const count = marineRequests.length;
    fireEvent.click(conditions);
    fireEvent.click(conditions);
    expect(marineRequests).toHaveLength(count);
  });

  it("groups conditions for a business and keeps weather and air quality lazy and independent", () => {
    airQualityProps.mockClear();
    renderOverview(ENRICHED);

    const conditions = screen.getByRole("button", { name: "conditions" });
    expect(conditions).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "weather" })).not.toBeInTheDocument();
    fireEvent.click(conditions);

    const weather = screen.getByRole("button", { name: "weather" });
    const airQuality = screen.getByRole("button", { name: "section" });
    expect(weather).toHaveAttribute("aria-expanded", "false");
    expect(airQuality).toHaveAttribute("aria-expanded", "false");
    expect(airQualityProps).not.toHaveBeenCalled();

    fireEvent.click(weather);
    expect(weather).toHaveAttribute("aria-expanded", "true");
    expect(airQuality).toHaveAttribute("aria-expanded", "false");
    expect(airQualityProps).not.toHaveBeenCalled();

    fireEvent.click(airQuality);
    expect(airQuality).toHaveAttribute("aria-expanded", "true");
    expect(weather).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("place-air-quality")).toBeVisible();
    expect(airQualityProps).toHaveBeenLastCalledWith({
      lat: 52.5,
      lng: 13.4,
      countryCode: "DE",
      subdivisionCode: "DE-BE",
    });
  });

  it("expands the air-quality disclosure from the keyboard", async () => {
    const user = userEvent.setup();
    airQualityProps.mockClear();
    renderOverview(ENRICHED);

    await user.click(screen.getByRole("button", { name: "conditions" }));
    const airQuality = screen.getByRole("button", { name: "section" });
    airQuality.focus();
    await user.keyboard("{Enter}");

    expect(airQuality).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("place-air-quality")).toBeVisible();
  });
});

describe("uncertain opening hours", () => {
  it("shows a field-specific source and check date only inside expanded hours", async () => {
    const user = userEvent.setup();
    renderOverview({
      ...ENRICHED,
      openingHours: "Mo-Fr 09:00-17:00",
      openingHoursInfo: { status: { isOpen: false, isUnknown: true, text: "Mo-Fr 09:00-17:00" } },
      openingHoursSource: { name: "survey", checkedAt: "2026-09-01", url: "javascript:alert(1)" },
    } as unknown as Place);
    expect(screen.queryByText("survey")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "unconfirmed" }));
    expect(screen.getByText(/survey/)).toBeVisible();
    expect(screen.queryByRole("link", { name: "survey" })).not.toBeInTheDocument();
    expect(screen.getByText(/checkedOn/)).toBeVisible();
  });

  it("shows an HTTP source link without manufacturing a check date", async () => {
    const user = userEvent.setup();
    renderOverview({
      ...ENRICHED,
      openingHours: "Mo-Fr 09:00-17:00",
      openingHoursInfo: { status: { isOpen: false, isUnknown: true, text: "Mo-Fr 09:00-17:00" } },
      openingHoursSource: { name: "OpenStreetMap", url: "https://www.openstreetmap.org/node/1" },
    } as unknown as Place);
    await user.click(screen.getByRole("button", { name: "unconfirmed" }));
    expect(screen.getByRole("link", { name: "OpenStreetMap" })).toHaveAttribute(
      "href",
      "https://www.openstreetmap.org/node/1",
    );
    expect(screen.queryByText(/checkedOn/)).not.toBeInTheDocument();
  });
  it("names the note on the hours and keeps the week and the reported value reachable", async () => {
    const user = userEvent.setup();
    renderOverview({
      ...ENRICHED,
      openingHours: 'Mo 09:00-17:00 || "by appointment"',
      openingHoursInfo: {
        status: {
          isOpen: false,
          isUnknown: true,
          text: "by appointment",
          comment: "by appointment",
          weekSchedule: [
            { weekday: 1, intervals: [{ from: "09:00", to: "17:00" }], isToday: true },
            {
              weekday: 2,
              intervals: [{ from: "00:00", to: "24:00", unknown: { comment: "by appointment" } }],
              isToday: false,
            },
          ],
        },
      },
    } as unknown as Place);

    const disclosure = screen.getByRole("button", { name: "by appointment" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText('Mo 09:00-17:00 || "by appointment"')).not.toBeInTheDocument();
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Monday").nextSibling).toHaveTextContent(/^9:00.*5:00/);
    expect(screen.getByText("Tuesday").nextSibling).toHaveTextContent("by appointment");
    expect(screen.getByText('Mo 09:00-17:00 || "by appointment"')).toBeVisible();
  });

  it("does not suggest an hours verdict when no hours were reported", () => {
    renderOverview({
      ...ENRICHED,
      openingHours: undefined,
      openingHoursInfo: undefined,
    } as unknown as Place);

    expect(screen.queryByText("unconfirmed")).not.toBeInTheDocument();
    expect(screen.queryByText("reportedHours")).not.toBeInTheDocument();
  });
});

function isBefore(first: Element, second: Element) {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

describe("visit order", () => {
  it("puts food amenities ahead of weather, with technical tags later and no duplicate facts", () => {
    const { container } = renderOverview({
      ...ENRICHED,
      openingHoursInfo: { status: { isOpen: true } },
      osmTags: {
        amenity: "cafe",
        cuisine: "mexican",
        takeaway: "yes",
        internet_access: "wlan",
        operator: "Operator Co",
        capacity: "40",
      },
    } as unknown as Place);

    const address = screen.getByText("Enriched Street 9, 10115 Berlin");
    const cuisine = screen.getByText("Mexican");
    const takeaway = screen.getByText("takeawayYes");
    const wifi = screen.getByText("wifiAvailable");
    const weather = screen.getByRole("button", { name: "conditions" });
    const operator = screen.getByText("Operator Co");
    const plusCode = container.querySelector('a[href^="https://plus.codes/"]');
    expect(plusCode).not.toBeNull();

    expect(isBefore(address, cuisine)).toBe(true);
    expect(isBefore(cuisine, weather)).toBe(true);
    expect(isBefore(takeaway, weather)).toBe(true);
    expect(isBefore(wifi, weather)).toBe(true);
    expect(isBefore(weather, operator)).toBe(true);
    expect(isBefore(weather, plusCode as Element)).toBe(true);
    // Local time is a location fact beside the Plus Code, not a condition:
    // it shows with the group still collapsed.
    const localTime = screen.getByTestId("place-local-time");
    expect(weather).toHaveAttribute("aria-expanded", "false");
    expect(isBefore(weather, localTime)).toBe(true);
    expect(localTime.nextElementSibling?.contains(plusCode)).toBe(true);
    expect(screen.getAllByText("Mexican")).toHaveLength(1);
    expect(screen.getAllByText("takeawayYes")).toHaveLength(1);
  });

  it("keeps weather ahead of amenities for a city and an explicit outdoor destination", () => {
    for (const tags of [
      { place: "city", internet_access: "wlan" },
      { natural: "beach", internet_access: "wlan" },
    ]) {
      const view = renderOverview({ ...ENRICHED, osmTags: tags } as unknown as Place);
      expect(
        isBefore(
          screen.getByRole("button", { name: "weather" }),
          screen.getByText("wifiAvailable"),
        ),
      ).toBe(true);
      view.unmount();
    }
  });

  it.each([
    ["from the nautical layer", { rawCategory: "nautical/anchorage" }],
    ["found in a search", { osmTags: { leisure: "marina" } }],
  ])("keeps marine conditions prominent for a harbor %s", (_, harbor) => {
    renderOverview({ ...ENRICHED, ...harbor } as unknown as Place);
    expect(screen.getByTestId("harbor-facilities")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "weather" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "conditions" })).not.toBeInTheDocument();
    expect(marineRequests.some((path) => path.endsWith("/tides"))).toBe(true);
    expect(marineRequests.some((path) => path.endsWith("/marine"))).toBe(true);
  });

  it("places OSM-only business email before weather without duplicating a contact already in Overview", () => {
    const { rerender } = renderOverview({
      ...ENRICHED,
      email: undefined,
      osmTags: { amenity: "bar", email: "info@example.org" },
    } as unknown as Place);
    const email = screen.getByRole("link", { name: "info@example.org" });
    expect(isBefore(email, screen.getByRole("button", { name: "conditions" }))).toBe(true);

    rerender(
      <PlaceOverviewTab
        place={
          {
            ...ENRICHED,
            email: "info@example.org",
            osmTags: { amenity: "bar", email: "info@example.org" },
          } as unknown as Place
        }
        isLoading={false}
        onNavigateToInfo={() => {}}
        onOpenDepartures={() => {}}
        onOpenLineDetail={() => {}}
      />,
    );
    expect(screen.getAllByRole("link", { name: "info@example.org" })).toHaveLength(1);
  });

  it("gives each phone number a link of its own", () => {
    renderOverview({ ...ENRICHED, phone: "+49 (0)30 1234; +49 157 88948011" } as unknown as Place);
    expect(screen.getByRole("link", { name: "+49 (0)30 1234" })).toHaveAttribute(
      "href",
      "tel:+49301234",
    );
    expect(screen.getByRole("link", { name: "+49 157 88948011" })).toHaveAttribute(
      "href",
      "tel:+4915788948011",
    );
  });

  it("does not render an empty prominent address row for a sparse place", () => {
    const { container } = renderOverview({
      ...ENRICHED,
      address: "  ",
      phone: undefined,
      website: undefined,
      email: undefined,
      osmTags: undefined,
    } as unknown as Place);
    expect(container.querySelector('a[href^="https://plus.codes/"]')).toBeVisible();
    expect(
      [...container.querySelectorAll("p")].filter((paragraph) => !paragraph.textContent?.trim()),
    ).toHaveLength(0);
  });

  it("shows two labeled landmark facts and a single visible Plus Code", () => {
    const { container } = renderOverview({
      ...ENRICHED,
      city: "Berlin",
      facts: [
        { label: "Opened", value: "1969" },
        { label: "Height", value: "368 m" },
        { label: "Architect", value: "Fritz Leonhardt" },
      ],
    } as unknown as Place);

    expect(screen.getByText("opened")).toBeVisible();
    expect(screen.getByText("1969")).toBeVisible();
    expect(screen.getByText("height")).toBeVisible();
    expect(screen.queryByText("architect")).not.toBeInTheDocument();

    const plusCode = computePlusCode(ENRICHED.coordinates);
    const link = container.querySelector('a[href^="https://plus.codes/"]');
    expect(link).toBeVisible();
    expect(link).toHaveTextContent("Berlin");
    expect(screen.queryByText(plusCode)).not.toBeInTheDocument();
  });

  it("places the mobile description after visit details and before conditions", () => {
    render(
      <MobileSheetContext.Provider
        value={{ inSheet: true, detent: "full", isExpanded: true, snapTo: () => {} }}
      >
        <PlaceOverviewTab
          place={ENRICHED}
          isLoading={false}
          onNavigateToInfo={() => {}}
          onOpenDepartures={() => {}}
          onOpenLineDetail={() => {}}
        />
      </MobileSheetContext.Provider>,
      { wrapper: createQueryWrapper() },
    );

    const address = screen.getByText("Enriched Street 9, 10115 Berlin");
    const description = screen.getByText("An enriched description from a knowledge provider.");
    const conditions = screen.getByRole("button", { name: "conditions" });
    expect(isBefore(address, description)).toBe(true);
    expect(isBefore(description, conditions)).toBe(true);
  });
});

describe("detail copy actions", () => {
  it("copies the address from the keyboard and announces success", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderOverview(ENRICHED);

    const copyAddress = screen.getByRole("button", { name: "copyAddress" });
    copyAddress.focus();
    await user.keyboard("{Enter}");

    expect(writeText).toHaveBeenCalledWith("Enriched Street 9, 10115 Berlin");
    expect(screen.getByRole("button", { name: "copied" })).toBe(copyAddress);
  });

  it("copies the canonical Plus Code while displaying only the short city form", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderOverview({ ...ENRICHED, city: "Berlin" } as unknown as Place);

    await user.click(screen.getByRole("button", { name: "copyPlusCode" }));
    expect(writeText).toHaveBeenCalledWith(computePlusCode(ENRICHED.coordinates));
  });
});

it("excludes hidden scalar socials and whitespace-only address from overview credits", () => {
  renderOverview({
    ...ENRICHED,
    address: "   ",
    socials: ["https://facebook.com/hidden"],
    fieldContributors: {
      socials: [{ sourceId: "hidden-socials", name: "Hidden social supplier" }],
      address: [{ sourceId: "hidden-address", name: "Hidden address supplier" }],
    },
  });
  expect(screen.queryByText("Hidden social supplier")).toBeNull();
  expect(screen.queryByText("Hidden address supplier")).toBeNull();
});

it("does not credit a raw schedule without a displayed hours status", () => {
  renderOverview({
    ...ENRICHED,
    openingHours: "24/7",
    openingHoursInfo: undefined,
    fieldContributors: {
      openingHours: [{ sourceId: "hidden-hours", name: "Hidden schedule supplier" }],
    },
  });
  expect(screen.queryByText("Hidden schedule supplier")).toBeNull();
});

describe("replacing a place's label", () => {
  afterEach(() => {
    session.data = null;
    vi.unstubAllGlobals();
    vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
  });

  // Answers writes with 503: the assertions only inspect which writes were sent.
  function stubLabelApi(existing: string, placeId = ENRICHED.id) {
    const writes: { method: string; path: string; body: unknown }[] = [];
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method !== "GET") {
        const text = await request.text();
        writes.push({ method: request.method, path, body: text ? JSON.parse(text) : null });
        return json(503, { error: "Service unavailable" });
      }
      if (path === "/api/saved/labels") {
        return json(200, {
          labels: [
            {
              id: "0193e4a0-0000-7000-8000-000000000201",
              label: existing,
              icon: null,
              name: ENRICHED.name,
              address: null,
              lat: 52.5,
              lng: 13.4,
              placeId,
              ids: { wikidata: "Q42", instagram: "shell" },
              fieldContributors: null,
            },
          ],
        });
      }
      if (path === "/api/saved/lists") return json(200, { lists: [] });
      if (path === "/api/saved/check") return json(200, { listIds: [] });
      return json(404, { error: "Not found" });
    });
    return writes;
  }

  function renderSignedIn() {
    session.data = { user: { id: "user-1" } };
    render(
      <>
        <PlaceOverviewTab
          place={{ ...ENRICHED, ids: { ...ENRICHED.ids, instagram: "shell" } }}
          isLoading={false}
          onNavigateToInfo={() => {}}
          onOpenDepartures={() => {}}
          onOpenLineDetail={() => {}}
        />
        <MutationErrorNotice />
      </>,
      { wrapper: createQueryWrapper() },
    );
  }

  it("does not replace another outlet's label on a shared brand or account", async () => {
    const writes = stubLabelApi("office", "osm:node/2");
    const user = userEvent.setup();
    renderSignedIn();
    await user.click(await screen.findByText("addLabel"));
    await user.click(screen.getByRole("button", { name: "home" }));
    await screen.findByRole("alert");
    expect(writes[0]?.body).not.toHaveProperty("replaces");
  });

  it("sends one replacing write and keeps the old label when that write fails", async () => {
    const writes = stubLabelApi("office");
    const user = userEvent.setup();
    renderSignedIn();

    await user.click(await screen.findByText("Office"));
    await user.click(screen.getByRole("button", { name: "home" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("common.actionFailed");
    expect(writes).toEqual([
      {
        method: "PUT",
        path: "/api/saved/labels/home",
        body: expect.objectContaining({ replaces: "office", placeId: ENRICHED.id }),
      },
    ]);
    expect(screen.getByText("Office")).toBeInTheDocument();
  });

  it("keeps a custom label when the edit dialog is confirmed unchanged", async () => {
    const writes = stubLabelApi("office");
    const user = userEvent.setup();
    renderSignedIn();

    await user.click(await screen.findByText("Office"));
    expect(screen.getByRole("textbox", { name: "label" })).toHaveValue("office");
    await user.click(screen.getByRole("button", { name: "done" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writes).toEqual([]);
    expect(screen.getByText("Office")).toBeInTheDocument();
  });

  it("keeps a custom label when the same text is retyped with surrounding spaces", async () => {
    const writes = stubLabelApi("office");
    const user = userEvent.setup();
    renderSignedIn();

    await user.click(await screen.findByText("Office"));
    const field = screen.getByRole("textbox", { name: "label" });
    await user.clear(field);
    await user.type(field, "  office  {Enter}");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writes).toEqual([]);
  });

  it("sets the new label when the edit dialog text changes", async () => {
    const writes = stubLabelApi("office");
    const user = userEvent.setup();
    renderSignedIn();

    await user.click(await screen.findByText("Office"));
    const field = screen.getByRole("textbox", { name: "label" });
    await user.clear(field);
    await user.type(field, "studio");
    await user.click(screen.getByRole("button", { name: "done" }));

    await waitFor(() =>
      expect(writes).toEqual([
        {
          method: "PUT",
          path: "/api/saved/labels/studio",
          body: expect.objectContaining({ replaces: "office", placeId: ENRICHED.id }),
        },
      ]),
    );
  });

  it("removes a custom label when the field is cleared", async () => {
    const writes = stubLabelApi("office");
    const user = userEvent.setup();
    renderSignedIn();

    await user.click(await screen.findByText("Office"));
    await user.clear(screen.getByRole("textbox", { name: "label" }));
    await user.click(screen.getByRole("button", { name: "done" }));

    await waitFor(() =>
      expect(writes).toEqual([{ method: "DELETE", path: "/api/saved/labels/office", body: null }]),
    );
  });

  it("pressing Enter on the empty field keeps a Home label", async () => {
    const writes = stubLabelApi("home");
    const user = userEvent.setup();
    renderSignedIn();

    await user.click(await screen.findByText("Home"));
    const field = screen.getByRole("textbox", { name: "label" });
    expect(field).toHaveValue("");
    await user.click(field);
    await user.keyboard("{Enter}");

    await waitFor(() => expect(writes).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writes).toEqual([]);
  });
});
