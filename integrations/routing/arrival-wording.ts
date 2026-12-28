// biome-ignore lint/style/noRestrictedImports: backend routing; never bundled for the browser
import { createTranslator, resolveLocale } from "@openmapx/i18n";
import type { Route, RouteStep, RoutingProvider } from "@openmapx/provider-kit/routing";

function side(modifier: string | undefined): "left" | "right" | "ahead" {
  if (modifier?.includes("left")) return "left";
  return modifier?.includes("right") ? "right" : "ahead";
}

/** How Valhalla joins a phrase to the one before: "Turn right. Then, in 80 meters, …". */
const JOINED = /[.!?] (?:Then|Dann)(?:, in (?:[^,]|,\d)+,)? $/;

/**
 * Engines end every leg with the text for the destination. Where the trip goes
 * on, the arrival is one at a stop. The voice reads the instruction of a step
 * without spoken phrases, so one text serves the lists, the banner and the voice.
 */
export function wordStopArrivals(route: Route, lang?: string): Route {
  const locale = resolveLocale(lang);
  // Valhalla also narrates in languages without texts here, and mixing two is no help.
  const translated = !lang || lang.toLowerCase().split("-")[0] === locale;
  if (!translated) return route;

  const t = createTranslator(locale, "directions");
  const arrival = (step: RouteStep) => t("stopArrival", { side: side(step.maneuver?.modifier) });
  const isArrival = (step: RouteStep | undefined) => step?.maneuver?.type === "arrive";
  /** The text of a step before an arrival, which can end with the phrase of that arrival. */
  const wordJoined = (text: string | undefined, next: RouteStep) => {
    for (const phrase of [next.verbalAlert, next.verbalPre]) {
      const before = phrase && text?.endsWith(phrase) && text.slice(0, -phrase.length);
      if (before && JOINED.test(before)) return before + arrival(next);
    }
    return text;
  };
  const word = (steps: RouteStep[]): RouteStep[] =>
    steps.map((step, index) => {
      if (isArrival(step))
        return {
          ...step,
          instruction: arrival(step),
          verbalAlert: undefined,
          verbalPre: undefined,
          verbalPost: undefined,
          verbalSuccinct: undefined,
        };
      const next = steps[index + 1];
      if (!next || !isArrival(next)) return step;
      return {
        ...step,
        verbalPre: wordJoined(step.verbalPre, next),
        verbalSuccinct: wordJoined(step.verbalSuccinct, next),
      };
    });

  const toLastStop = route.legs.slice(0, -1);
  const arrivalsOf = (steps: RouteStep[]) =>
    steps.flatMap((step, index) => (isArrival(step) ? [index] : []));
  // An engine can list its steps for the whole route differently than for the legs.
  // Only the same arrivals tell which of them are at stops.
  const arrivals = arrivalsOf(route.steps);
  const stopCount = arrivalsOf(toLastStop.flatMap((leg) => leg.steps)).length;
  const sameArrivals =
    arrivals.length === arrivalsOf(route.legs.flatMap((leg) => leg.steps)).length;
  const stepCount = sameArrivals ? (arrivals[stopCount - 1] ?? -1) + 1 : 0;
  return {
    ...route,
    legs: [
      ...toLastStop.map((leg) => ({ ...leg, steps: word(leg.steps) })),
      ...route.legs.slice(-1),
    ],
    steps: [...word(route.steps.slice(0, stepCount)), ...route.steps.slice(stepCount)],
  };
}

/** The same provider, with the arrivals at the stops of its routes worded as such. */
export function withStopArrivals(provider: RoutingProvider): RoutingProvider {
  type Plan = RoutingProvider["getRoute"];
  const worded =
    (plan: Plan): Plan =>
    async (waypoints, mode, options) => {
      const result = await plan.call(provider, waypoints, mode, options);
      if (waypoints.length < 3) return result;
      const routes = result.routes.map((route) => wordStopArrivals(route, options?.lang));
      return { ...result, routes };
    };
  const wrapped: RoutingProvider = Object.create(provider);
  wrapped.getRoute = worded(provider.getRoute);
  if (provider.optimizeRoute) wrapped.optimizeRoute = worded(provider.optimizeRoute);
  return wrapped;
}
