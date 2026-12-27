import { CATEGORY_DEFINITIONS, weatherCodeToDescription } from "@openmapx/core";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import de from "@openmapx/i18n/locales/de.json";
import en from "@openmapx/i18n/locales/en.json";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { useWeatherCondition } from "@/integration-api/components/useWeatherCondition";
import { renderWithIntl } from "@/test/intl";
import { OFFLINE_CATEGORIES } from "./offlineSearch";
import { useCategoryName, useSearchCategoryName } from "./useCategoryNames";

const source = (id: string, label?: string, translated?: string) =>
  ({
    id,
    frontend: { searchCategory: { id, label } },
    strings: { de: { name: "Kraftstoffpreise", searchCategory: translated } },
  }) as unknown as IntegrationMetadata;

function Names() {
  const category = useCategoryName();
  const searchCategory = useSearchCategoryName();
  const condition = useWeatherCondition();
  const names = [
    category("pharmacies"),
    category("not-built-in"),
    searchCategory(source("fuel", "Gas Stations", "Tankstellen")),
    searchCategory(source("acme-lockers", "Lockers")),
    searchCategory(source("acme-lockers")),
    condition(61),
    condition(999),
  ];
  return <p>{names.join(", ")}</p>;
}

it("names categories, data sources and the weather in the app's language", async () => {
  await renderWithIntl(<Names />, { locale: "de", messages: de });
  expect(
    screen.getByText(
      "Apotheken, not-built-in, Tankstellen, Lockers, acme-lockers, Leichter Regen, Unbekannt",
    ),
  ).toBeInTheDocument();
});

it("has a name for every category and weather code", () => {
  expect(en.category.names).toEqual(
    Object.fromEntries(
      [...CATEGORY_DEFINITIONS, ...OFFLINE_CATEGORIES].map(({ id, label }) => [id, label]),
    ),
  );
  const { unknown, ...conditions } = en.weather.conditions;
  expect(unknown).toBe(weatherCodeToDescription(-1));
  for (const [code, text] of Object.entries(conditions))
    expect(weatherCodeToDescription(Number(code))).toBe(text);
});
