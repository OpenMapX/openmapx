import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  buildAttributionPresentation,
  parseAttributionHtml,
  projectAttributionPresentations,
} from "../../packages/core/src/attribution/attribution-api";
import { dataSourceToAttribution } from "../../packages/extension-contracts/src/contributors";

function sources(id: string) {
  const manifest = JSON.parse(
    readFileSync(resolve("integrations", id, "manifest.json"), "utf8"),
  ) as { dataSources: Parameters<typeof dataSourceToAttribution>[0][] };
  return manifest.dataSources.map(dataSourceToAttribution);
}
function get(id: string, name: string) {
  const value = sources(id).find((a) => a.sourceId === name);
  if (!value) throw new Error(name);
  return value;
}
it.each([
  "transit-motis",
  "geocoding-motis",
  "live-transit-motis",
  "car-sharing",
  "bike-sharing",
  "scooter-sharing",
])("links Transitous sources once without losing separate feed duties in %s", (id) => {
  const service = get(id, "transitous");
  const operator = { sourceId: "tram", name: "Tram", attributionText: "Operator notice" };
  const result = projectAttributionPresentations(
    [service, service, operator].map((a) => buildAttributionPresentation(a, "content")),
  );
  const html = result.visible.map((n) => n.html).join(" ");
  expect(
    parseAttributionHtml(html).links.filter((l) => l.url === "https://transitous.org/sources/"),
  ).toEqual([{ label: "Transitous sources", url: "https://transitous.org/sources/" }]);
  expect(html).toContain("Operator notice");
  expect(result.fullHtml.join(" ")).toContain("Public transport data via");
});
it("links each Swiss source, retains the TfL statements and protects non-equivalent destinations", () => {
  const swiss = ["live-transit-siri-sx-ch", "transit-opentransportdata-ch"]
    .flatMap(sources)
    .filter((a) => a.attributionText?.includes("opentransportdata.swiss"));
  expect(swiss).toHaveLength(12);
  for (const a of swiss)
    expect(
      parseAttributionHtml(buildAttributionPresentation(a, "content").visibleHtml).links,
    ).toEqual([{ label: "opentransportdata.swiss", url: "https://opentransportdata.swiss/" }]);
  const tfl = buildAttributionPresentation(get("transit-tfl", "tfl"), "content");
  for (const word of [
    "Powered by TfL Open Data",
    "Contains OS data © Crown copyright and database rights 2016",
    "Geomni UK Map data © and database rights [2019]",
  ])
    expect(tfl.visibleHtml).toContain(word);
  expect(get("geocoding-photon", "tachyon").attributionText).toContain(
    "geocoders.md#tachyon-address-registers",
  );
  expect(
    buildAttributionPresentation(get("transit-transitland", "transitland"), "content").visibleHtml,
  ).toContain("https://www.transit.land/terms");
  expect(
    buildAttributionPresentation(get("ride-deeplink", "uber"), "content").visibleHtml,
  ).toContain("https://developer.uber.com/docs/businesses/terms-of-use");
});
