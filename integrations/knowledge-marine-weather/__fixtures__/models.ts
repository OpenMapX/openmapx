/** Synthetic subset of the two-model response checked with the three-day GMT query. */
export function marineFixture(time = ["2026-06-14T00:00", "2026-06-14T01:00"]) {
  const values: Record<string, [string, number, number]> = {
    wave_height: ["m", 1.2, 0.9],
    wave_direction: ["°", 210, 215],
    wave_period: ["s", 6.5, 6.7],
    wind_wave_height: ["m", 0.8, 0.9],
    wind_wave_direction: ["°", 200, 205],
    wind_wave_period: ["s", 4, 4.1],
    swell_wave_height: ["m", 0.9, 1],
    swell_wave_direction: ["°", 220, 225],
    swell_wave_period: ["s", 9, 9.2],
    ocean_current_velocity: ["m/s", 0.3, 0.4],
    ocean_current_direction: ["°", 180, 185],
    sea_level_height_msl: ["m", 0.12, -0.05],
  };
  const hourly: Record<`${string}_meteofrance_${string}`, (number | null)[]> & { time: string[] } =
    { time };
  const hourly_units: Record<string, string> = { time: "iso8601" };
  for (const [field, [unit, a, b]] of Object.entries(values)) {
    for (const model of ["wave", "currents"]) {
      const key = `${field}_meteofrance_${model}` as const;
      const present = field.includes("wave") === (model === "wave");
      hourly[key] = time.map((_, i) => (present ? (i % 2 === 0 ? a : b) : null));
      hourly_units[key] = present ? unit : "undefined";
    }
  }
  return { timezone: "GMT", utc_offset_seconds: 0, hourly_units, hourly };
}
