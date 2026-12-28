import { useSettingsStore } from "@openmapx/core";
import de from "@openmapx/i18n/locales/de.json";
import { afterEach, expect, it } from "vitest";
import { renderWithIntl } from "@/test/intl";
import { PlaceTagDetails } from "./PlaceTagDetails";

afterEach(() => {
  useSettingsStore.setState({ units: "metric" });
});

const CHURCH_CAFE = {
  cuisine: "coffee_shop;regional;smoked_fish",
  religion: "christian",
  denomination: "roman_catholic",
  surface: "paving_stones",
  ele: "173.4",
  height: "12.5",
  "building:levels": "1",
  start_date: "1898-05",
  description: "Small café",
  "description:de": "Kleines Café",
};

async function textsOf(tags: Record<string, string>) {
  const { container } = await renderWithIntl(<PlaceTagDetails osmTags={tags} />, {
    locale: "de",
    messages: de,
  });
  return Array.from(container.querySelectorAll("p"), (element) => element.textContent);
}

it("names OpenStreetMap values in the reader's language", async () => {
  expect(await textsOf(CHURCH_CAFE)).toEqual([
    "Kaffee, Regional, Smoked fish",
    "Christlich, Römisch-katholisch",
    "Höhe 173,4 m",
    "Pflastersteine",
    "12,5 m hoch",
    "1 Stockwerk",
    "Seit Mai 1898",
    "Kleines Café",
  ]);
});

it("shows metres in the reader's units", async () => {
  useSettingsStore.setState({ units: "imperial" });
  expect(await textsOf({ ele: "173.4", height: "12.5" })).toEqual(["Höhe 569 ft", "41 ft hoch"]);
});

it("says what a doctor treats and which sports a place offers", async () => {
  expect(await textsOf({ "healthcare:speciality": "general; internal;dentist" })).toEqual([
    "Allgemeinmedizin, Innere Medizin, Zahnmedizin",
  ]);
  expect(await textsOf({ sport: "soccer;beachvolleyball;tennis" })).toEqual([
    "Fußball, Beachvolleyball, Tennis",
  ]);
  expect(await textsOf({ sport: "yes" })).toEqual([]);
});
