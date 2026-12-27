import type { EvDirectionsResult } from "@openmapx/core";
import de from "@openmapx/i18n/locales/de.json";
import en from "@openmapx/i18n/locales/en.json";
import { describe, expect, it, vi } from "vitest";
import { createQueryWrapper } from "@/test";
import { renderWithIntl } from "@/test/intl";
import { EvPlanCard } from "./EvPlanCard";

// The card looks up the data-source list for the charger category; no source is
// listed here, as when the list has not loaded.
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useDataSources: () => ({ data: { sources: [] }, isLoading: false }),
}));

const NB = " ";

const result: EvDirectionsResult = {
  routes: [
    { distance: 300_000, duration: 12_000, geometry: [], legs: [], steps: [], mode: "driving" },
  ],
  activeRouteIndex: 0,
  waypoints: [
    [6.08, 50.78],
    [6.95, 50.94],
  ],
  stops: [
    {
      station: {
        id: "oc:feature:de-bnetza-charging:1",
        name: "Ionity Aachen",
        coordinates: [6, 50],
      },
      connector: "ccs2",
      powerKw: 150,
      operator: "Ionity",
      isPreferredNetwork: false,
      arriveSocPct: 12,
      departSocPct: 80,
      chargeSeconds: 1500,
      addedKwh: 40,
      tariffPrice: { amount: 0.389, currency: "EUR", unit: "kWh" },
      estimatedCost: { amount: 15.56, currency: "EUR" },
      attributions: [],
    },
  ],
  totals: { driveSeconds: 12_000, chargeSeconds: 1500, energyKwh: 55 },
  warnings: [],
};

async function cardIn(locale: "en" | "de", shown: EvDirectionsResult = result) {
  const Wrapper = createQueryWrapper();
  return renderWithIntl(
    <Wrapper>
      <EvPlanCard result={shown} />
    </Wrapper>,
    { locale, messages: locale === "de" ? de : en },
  );
}

/** The plan with its one stop priced per hour of charging. */
const hourly: EvDirectionsResult = {
  ...result,
  stops: result.stops.map((stop) => ({
    ...stop,
    tariffPrice: { amount: 6, currency: "EUR", unit: "h" as const },
    estimatedCost: undefined,
  })),
};

/** The leaf element whose raw text (no-break spaces kept) is exactly `text`. */
const exactly = (text: string) => (_: string, el: Element | null) =>
  el !== null && el.children.length === 0 && el.textContent === text;

describe("EvPlanCard prices", () => {
  it("writes the tariff price and the stop cost in the reader's locale", async () => {
    const english = await cardIn("en");
    english.getByText(exactly("€15.56, €0.389/kWh"));
    english.unmount();

    const german = await cardIn("de");
    german.getByText(exactly(`15,56${NB}€, 0,389${NB}€/kWh`));
    expect(german.queryByText(/EUR/)).toBeNull();
  });

  it("names an hourly price's unit as the charger's place card does", async () => {
    const english = await cardIn("en", hourly);
    english.getByText(exactly("€6.00/h"));
    english.unmount();

    const german = await cardIn("de", hourly);
    german.getByText(exactly(`6,00${NB}€/Std.`));
  });

  it("says where to charge more for a trip that ends with little charge", async () => {
    const low = (stops: EvDirectionsResult["stops"]): EvDirectionsResult => ({
      ...result,
      stops,
      warnings: [{ kind: "tight-margin", legIndex: stops.length }],
    });
    const full = result.stops.map((stop) => ({ ...stop, departSocPct: 100 }));
    for (const [locale, stops, text] of [
      ["en", [], "with little charge to spare. Charge more before you leave if you can."],
      ["en", result.stops, "with little charge to spare. Charge longer at Ionity Aachen."],
      ["en", full, "You reach your destination with little charge to spare."],
      ["de", [], "beim Ladestand. Lade vor der Abfahrt mehr, wenn du kannst."],
      ["de", result.stops, "beim Ladestand. Lade an der Station Ionity Aachen länger."],
    ] as const) {
      const card = await cardIn(locale, low([...stops]));
      expect(card.getByRole("alert").textContent?.trimEnd().endsWith(text)).toBe(true);
      card.unmount();
    }
  });
});
