import { z } from "zod/v4";

/** Only facts safe to give the data worker and Admin. No paths or raw environment. */
export const dataUpdateFactsSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).max(256),
  region: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/)
    .max(128)
    .nullable(),
  countries: z.array(z.string().regex(/^[A-Z]{2,3}$/)).max(256),
  basemap: z.enum(["hosted", "build", "openfreemap"]),
  motisRegion: z.string().max(128).nullable().optional(),
  streetConsumer: z.boolean().optional(),
  glyphConsumer: z.boolean().optional(),
});
export type DataUpdateFacts = z.infer<typeof dataUpdateFactsSchema>;
export const dataUpdateBuildSchema = z.enum(["osrm", "otp", "pelias", "tileserver"]);
export const dataUpdateStepSchema = z.enum(["osm", "transit", "fonts"]);
export type DataUpdateStep = z.infer<typeof dataUpdateStepSchema>;
export type SelectedDataSteps = ReturnType<typeof selectDataUpdateSteps>;

export function appliedUpdateFacts(
  enabled: string[],
  region: string | null,
  env: Readonly<Record<string, string | undefined>>,
  links: readonly { dataType: string }[],
): DataUpdateFacts {
  const list = (value?: string) =>
    value
      ?.split(",")
      .map((v) => v.trim().toUpperCase())
      .filter(Boolean) ?? [];
  const configured = list(env.TRANSITOUS_COUNTRIES);
  const countries = configured.length
    ? configured
    : list(env.MOTIS_FEED_ALLOW_LIST).flatMap((id) => /^([A-Z]{2,3})_/.exec(id)?.[1] ?? []);
  return dataUpdateFactsSchema.parse({
    version: 1,
    enabled: [...enabled].sort(),
    region,
    ...(enabled.includes("motis") ? { motisRegion: env.MOTIS_REGION?.trim() || region } : {}),
    countries: [...new Set(countries)].sort(),
    basemap: env.TILESERVER_BASEMAP?.trim().toLowerCase() || "build",
    streetConsumer: links.some((e) => e.dataType === "osm-pbf"),
    glyphConsumer: links.some((e) => e.dataType === "tile-fonts"),
  });
}

/** Select from the actual deployment, never the catalog of installable services. */
export function selectDataUpdateSteps(
  facts: DataUpdateFacts,
  request: { region?: string; countries?: readonly string[] },
) {
  const enabled = new Set(facts.enabled);
  const builds = dataUpdateBuildSchema.options.filter(
    (id) => enabled.has(id) && (id !== "tileserver" || facts.basemap !== "openfreemap"),
  );
  const transit = enabled.has("motis") || !!request.countries?.length;
  const streets =
    !!request.region ||
    !!facts.streetConsumer ||
    builds.length > 0 ||
    ["motis", "regol-server", "valhalla", "nominatim", "overpass"].some((id) => enabled.has(id));
  const steps: DataUpdateStep[] = [];
  const region = streets ? (request.region ?? facts.region ?? facts.motisRegion ?? null) : null;
  const countries = transit
    ? [...new Set((request.countries ?? facts.countries).map((c) => c.toUpperCase()))].sort()
    : [];
  if (streets) {
    if (!region || !dataUpdateFactsSchema.shape.region.safeParse(region).success)
      throw Error("Set a valid OSM region for the selected services");
    if (enabled.has("motis") && facts.motisRegion && facts.motisRegion !== region)
      throw Error(
        "The requested street extract differs from MOTIS_REGION. Align the regions or update individual datasets.",
      );
    steps.push("osm");
  }
  if (transit) {
    if (!countries.length || !dataUpdateFactsSchema.shape.countries.safeParse(countries).success)
      throw Error("Select transit countries for this update");
    steps.push("transit");
  }
  if (enabled.has("tileserver") || facts.glyphConsumer) steps.push("fonts");
  const followUp = [
    ...(enabled.has("overpass") ? ["convert-overpass"] : []),
    ...(enabled.has("valhalla") ? ["activate-valhalla"] : []),
    ...(enabled.has("regol-server") ? ["verify-regional-search"] : []),
    ...(enabled.has("nominatim") ? ["verify-nominatim"] : []),
    ...(enabled.has("otp") && !transit ? ["check-gtfs"] : []),
  ];
  return { steps, builds, region, countries, followUp };
}
