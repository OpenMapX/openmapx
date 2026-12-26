import type { LngLat, WeatherForecast, WeatherOptions } from "@openmapx/core";
import { type HostIntegrationContext, scalarQueries } from "@openmapx/integration-framework";
import { createWeatherOrchestrator } from "./orchestrator.js";

function roundCoord2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2);
}

export function setup(ctx: HostIntegrationContext): void {
  const orchestrator = createWeatherOrchestrator(ctx);

  ctx.registerRoute("GET", "/current", async (req, reply) => {
    const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
    const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");

    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      reply.status(400).send({ error: "Invalid coordinates" });
      return;
    }

    const coords: LngLat = [lng, lat];
    const options: WeatherOptions = {
      lang: scalarQueries(req.query).lang,
      units: (scalarQueries(req.query).units as "metric" | "imperial") ?? "metric",
    };

    try {
      // As for the forecast: a policy change must reacquire from eligible
      // fallbacks instead of replaying a supplier the policy now disallows.
      const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
      const policyKey = JSON.stringify([...disallowed].sort());
      const key = `weather:current:contributors-v4:${roundCoord2(lat)},${roundCoord2(lng)}:${options.units}:${policyKey}:${ctx.getProviderOrderFingerprint("weather")}`;
      const result = await ctx.cache.withCache(key, 300, async () => {
        const data = await orchestrator.getCurrentWeather(coords, options);
        if (!data) throw new Error("No weather data available");
        return data;
      });
      reply.header("Cache-Control", "public, max-age=300");
      reply.send(result);
    } catch {
      reply.status(502).send({ error: "Weather data unavailable" });
    }
  });

  ctx.registerRoute("GET", "/forecast", async (req, reply) => {
    const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
    const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");

    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      reply.status(400).send({ error: "Invalid coordinates" });
      return;
    }

    const coords: LngLat = [lng, lat];
    const hours = Math.min(Number.parseInt(scalarQueries(req.query).hours ?? "48", 10), 168);
    const days = Math.min(Number.parseInt(scalarQueries(req.query).days ?? "3", 10), 16);
    const options: WeatherOptions = {
      lang: scalarQueries(req.query).lang,
      units: (scalarQueries(req.query).units as "metric" | "imperial") ?? "metric",
    };

    try {
      // A policy change must reacquire from eligible fallbacks, rather than
      // replaying a cached supplier the host response filter would remove.
      const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
      const policyKey = JSON.stringify([...disallowed].sort());
      const key = `weather:forecast:contributors-v3:${roundCoord2(lat)},${roundCoord2(lng)}:${hours}:${days}:${options.units}:${policyKey}:${ctx.getProviderOrderFingerprint("weather")}`;
      const result = await ctx.cache.withCache(key, 600, async (): Promise<WeatherForecast> => {
        const [hourly, daily] = await Promise.all([
          orchestrator.getHourlyForecast(coords, hours, options),
          orchestrator.getDailyForecast(coords, days, options),
        ]);
        if (!hourly.source && !daily.source) throw new Error("No eligible forecast");
        return { hourly, daily };
      });
      reply.header("Cache-Control", "public, max-age=600");
      reply.send(result);
    } catch {
      reply.status(502).send({ error: "Forecast data unavailable" });
    }
  });
}
