import type { Route, RouteStep } from "@openmapx/core";
// biome-ignore lint/style/noRestrictedImports: backend routing provider; never bundled for the browser
import { createTranslator } from "@openmapx/i18n";

/** How many metres the steps follow each street, by the name of its longest stretch. */
function metresPerStreet(steps: readonly RouteStep[]): Map<string, number> {
  const metres = new Map<string, number>();
  for (const step of steps) {
    const name = step.roadNames?.[0];
    if (name) metres.set(name, (metres.get(name) ?? 0) + step.distance);
  }
  return metres;
}

/**
 * "via", in the reader's language, and the street each of these routes follows
 * further than any other of them does, so that alternatives read apart. Where
 * none stands out, or for a single route, it is the street followed furthest.
 * The first street would be the same for all of them, and on a sidewalk network
 * it can be a 5 m jog.
 */
export function viaSummaries(
  routes: readonly Pick<Route, "steps">[],
  lang?: string,
): (string | undefined)[] {
  const t = createTranslator(lang, "directions");
  const streets = routes.map((route) => metresPerStreet(route.steps));
  return streets.map((own) => {
    const others = streets.filter((other) => other !== own);
    const [best] = [...own]
      .map(([name, metres]) => ({
        name,
        metres,
        lead: metres - Math.max(0, ...others.map((other) => other.get(name) ?? 0)),
      }))
      .sort((a, b) => b.lead - a.lead || b.metres - a.metres);
    return best && t("viaRoad", { road: best.name });
  });
}
