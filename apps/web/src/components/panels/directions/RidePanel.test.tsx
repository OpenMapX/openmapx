import { useRideStore, useSettingsStore } from "@openmapx/core";
import { de, en } from "@openmapx/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { enterDateTime } from "@/test/dateTimeField";

let providers: import("@openmapx/core").RideProvidersResponse = {
  providers: [
    {
      id: "uber",
      name: "Uber",
      homepage: "https://www.uber.com/",
      capabilities: { deepLink: true, quote: false, booking: false, tracking: false },
      permitsComparison: false,
      availability: { available: true, coverageChecked: false, products: [] },
      handoffCarriesCoordinates: true,
      isDefault: true,
    },
    {
      id: "bolt",
      name: "Bolt",
      homepage: "https://bolt.eu/",
      capabilities: { deepLink: true, quote: false, booking: false, tracking: false },
      permitsComparison: false,
      availability: { available: true, coverageChecked: false, products: [] },
      handoffCarriesCoordinates: false,
      isDefault: false,
    },
  ],
  defaultProvider: "uber",
  comparison: { allowed: false, comparableProviderIds: [] as string[] },
};

let quoteResults: unknown[] = [];

vi.mock("@openmapx/core", async () => {
  const actual = await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core");
  return {
    ...actual,
    useRideProviders: () => ({ data: providers, isLoading: false }),
    useRideQuotes: () => ({
      results: quoteResults,
      isLoading: false,
      expiresAt:
        (quoteResults[0] as { quotes?: { expiresAt: string }[] })?.quotes?.[0]?.expiresAt ?? null,
      refetch: vi.fn(),
    }),
    useDirectionsStore: (selector: (s: unknown) => unknown) =>
      selector({
        waypoints: [
          { id: "origin", coords: [13.405, 52.52], label: "Berlin", type: "origin" },
          {
            id: "destination",
            coords: [13.377, 52.516],
            label: "Brandenburg Gate",
            type: "destination",
          },
        ],
      }),
  };
});

import { RidePanel } from "./RidePanel";

const renderPanel = (
  props: { route?: { distanceMeters: number; durationSeconds: number }; locale?: "en" | "de" } = {},
) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={props.locale ?? "en"}
        messages={props.locale === "de" ? de : en}
        timeZone="Europe/Berlin"
      >
        <RidePanel route={props.route} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
};

describe("RidePanel", () => {
  const baseProviders = providers;
  beforeEach(() => {
    quoteResults = [];
    providers = baseProviders;
  });

  function quote(name: string, amount?: number, eta = 300, currency = "EUR", min?: number) {
    return {
      productId: name,
      product: { id: name, name },
      pickupEtaSeconds: eta,
      expiresAt: "2099-01-01T00:00:00Z",
      fare:
        amount === undefined && min === undefined
          ? undefined
          : { amount, min, currency, basis: "quoted" },
    };
  }

  function comparison() {
    providers = {
      ...baseProviders,
      providers: baseProviders.providers.map((p) => ({
        ...p,
        capabilities: { ...p.capabilities, quote: true },
        permitsComparison: true,
      })),
      comparison: { allowed: true, comparableProviderIds: ["uber", "bolt"] },
    };
  }

  it("orders comparison providers and products by cheapest fare then pickup ETA", () => {
    comparison();
    quoteResults = [
      {
        providerId: "uber",
        attributions: [],
        quotes: [quote("Ride expensive", 30), quote("Ride slow", 10, 600)],
      },
      {
        providerId: "bolt",
        attributions: [],
        quotes: [
          quote("Ride missing"),
          quote("Ride range", undefined, 200, "EUR", 12),
          quote("Ride fast", 10, 60),
        ],
      },
    ];
    renderPanel();
    expect(screen.getAllByText(/^Ride (?!provider$)/).map((node) => node.textContent)).toEqual([
      "Ride fast",
      "Ride range",
      "Ride missing",
      "Ride slow",
      "Ride expensive",
    ]);
  });

  it("groups currencies without converting them and keeps equal quotes stable", () => {
    comparison();
    quoteResults = [
      { providerId: "uber", attributions: [], quotes: [quote("Ride dollars", 1, 1, "USD")] },
      {
        providerId: "bolt",
        attributions: [],
        quotes: [quote("Ride first", 20, 100), quote("Ride second", 20, 100)],
      },
    ];
    renderPanel();
    expect(screen.getAllByText(/^Ride (?!provider$)/).map((node) => node.textContent)).toEqual([
      "Ride first",
      "Ride second",
      "Ride dollars",
    ]);
  });

  it("uses ETA for unpriced or mixed-currency providers without inventing a cheapest fare", () => {
    comparison();
    quoteResults = [
      {
        providerId: "uber",
        attributions: [],
        quotes: [
          quote("Ride unknown ETA", undefined, Infinity),
          quote("Ride quick", undefined, 60),
        ],
      },
      {
        providerId: "bolt",
        attributions: [],
        quotes: [quote("Ride USD", 1, 200, "USD"), quote("Ride EUR", 100, 100)],
      },
    ];
    renderPanel();
    expect(screen.getAllByText(/^Ride (?!provider$)/).map((node) => node.textContent)).toEqual([
      "Ride quick",
      "Ride unknown ETA",
      "Ride EUR",
      "Ride USD",
    ]);
  });

  it("preserves provider product order when comparison is not permitted", () => {
    providers = {
      ...baseProviders,
      providers: baseProviders.providers.map((p) => ({
        ...p,
        capabilities: { ...p.capabilities, quote: true },
      })),
    };
    quoteResults = [
      {
        providerId: "uber",
        attributions: [],
        quotes: [quote("Ride original", 30), quote("Ride cheaper", 10)],
      },
    ];
    renderPanel();
    expect(screen.getAllByText(/^Ride (?!provider$)/).map((node) => node.textContent)).toEqual([
      "Ride original",
      "Ride cheaper",
    ]);
  });

  it("blocks booking and offers refresh when the expiry is unparseable", async () => {
    // `now >= Date.parse(x)` is false for NaN, which would leave the price up
    // forever; the canonical rule treats an unparseable expiry as expired.
    providers = {
      ...baseProviders,
      providers: [
        {
          ...nth(baseProviders.providers, 0),
          capabilities: { deepLink: true, quote: true, booking: false, tracking: false },
        },
        nth(baseProviders.providers, 1),
      ],
    };
    quoteResults = [
      {
        providerId: "uber",
        attributions: [],
        quotes: [{ ...quote("X", 123.45), expiresAt: "not-a-date" }],
      },
    ];
    renderPanel();
    expect(await screen.findByText(/out of date/i)).not.toBeNull();
    const book = screen.getByRole("button", { name: /book/i });
    expect(book).toBeDisabled();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      book.click();
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
    expect(screen.getByRole("button", { name: /refresh/i })).toBeInTheDocument();
  });

  it("warns that a coordinate-less provider will not carry the trip", async () => {
    renderPanel();
    expect(await screen.findByText("Uber")).toHaveTextContent("Uber");
    expect(screen.getByText("Bolt")).toHaveTextContent("Bolt");
    expect(screen.getByText(/availability is not checked/i)).toBeInTheDocument();
    expect(screen.queryByText(/cannot import your pickup and destination/i)).toBeNull();
    const initialActions = screen.getAllByRole("button", { name: /open in/i });
    expect(initialActions).toHaveLength(1);
    expect(initialActions[0]).toHaveTextContent(/uber/i);
    // Bolt publishes no parameterised link format, so selecting it must say so.
    await userEvent.click(await screen.findByText("Bolt"));
    expect(
      await screen.findByText(/Bolt cannot import your pickup and destination/i),
    ).toBeVisible();
    const selectedActions = screen.getAllByRole("button", { name: /open in/i });
    expect(selectedActions).toHaveLength(1);
    expect(selectedActions[0]).toHaveTextContent(/bolt/i);
  });
  it("does not render a failed quote envelope's static supplier notice", () => {
    comparison();
    quoteResults = [
      {
        providerId: "uber",
        quotes: [],
        attributions: [{ sourceId: "uber", name: "FAILED QUOTE SUPPLIER" }],
      },
    ];
    renderPanel();
    expect(screen.queryByText("FAILED QUOTE SUPPLIER")).toBeNull();
  });

  it("renders only the displayed quotes' canonical notices", () => {
    comparison();
    quoteResults = [
      {
        providerId: "uber",
        quotes: [
          {
            ...quote("Quoted ride", 12),
            contributors: [{ sourceId: "served", name: "Served quote notice" }],
          },
        ],
        attributions: [{ sourceId: "unused", name: "Unused envelope notice" }],
      },
    ];
    renderPanel();
    expect(screen.getByText("Served quote notice")).toBeInTheDocument();
    expect(screen.queryByText("Unused envelope notice")).toBeNull();
  });
});

it("sets and clears a pre-booked pickup time", async () => {
  providers = {
    ...providers,
    providers: [
      {
        ...nth(providers.providers, 0),
        capabilities: { deepLink: true, quote: true, booking: false, tracking: false },
        availability: {
          available: true,
          coverageChecked: true,
          products: [],
          bookingRules: { bookingType: 1, priorNoticeMinutesMin: 30 },
          contributors: [],
        },
      },
    ],
  };
  renderPanel();
  await enterDateTime(screen.getByRole("group", { name: "Pick up at" }), "2026-07-04T18:05");
  expect(useRideStore.getState().pickupAt).toBe("2026-07-04T18:05");

  await userEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(useRideStore.getState().pickupAt).toBeNull();
});

it("credits displayed availability rules when quote acquisition returned no quotes", () => {
  providers = {
    ...providers,
    providers: [
      {
        ...nth(providers.providers, 0),
        capabilities: { deepLink: true, quote: true, booking: false, tracking: false },
        availability: {
          available: true,
          coverageChecked: true,
          products: [],
          bookingRules: { bookingType: 1, priorNoticeMinutesMin: 30 },
          contributors: [{ sourceId: "rules", name: "Availability rules supplier" }],
        },
      },
    ],
  };
  quoteResults = [{ providerId: "uber", quotes: [], attributions: [] }];
  renderPanel();
  expect(screen.getByText(/30 minutes/)).toBeInTheDocument();
  expect(screen.getByText(/Availability rules supplier/)).toBeInTheDocument();
});

describe("RidePanel trip summary", () => {
  const route = { distanceMeters: 400_000, durationSeconds: 45 };
  afterEach(() => useSettingsStore.setState({ units: "metric" }));

  it("writes an imperial distance in whole miles", () => {
    useSettingsStore.setState({ units: "imperial" });
    renderPanel({ route });
    expect(screen.getByText("249 mi, about 45 sec by car")).toBeInTheDocument();
  });

  it("writes a metric distance in whole kilometres", () => {
    useSettingsStore.setState({ units: "metric" });
    renderPanel({ route });
    expect(screen.getByText("400 km, about 45 sec by car")).toBeInTheDocument();
  });

  it("words a duration under a minute in German", () => {
    renderPanel({ route, locale: "de" });
    expect(screen.getByText("400 km, etwa 45 Sek. mit dem Auto")).toBeInTheDocument();
    expect(screen.queryByText(/45 sec/)).toBeNull();
  });
});
