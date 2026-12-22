import type {
  DailyForecastPoint,
  HourlyForecastPoint,
  LngLat,
  WeatherForecastResponse,
  WeatherOptions,
  WeatherResponse,
} from "@openmapx/core";
import {
  asModifiedContributors,
  type ContributingRecord,
  captureIntegrationContributorCatalogue,
  captureResultContributors,
  collectOrderedProviders,
  contributorsForRecords,
  type HostIntegrationContext,
  resolveCapturedContributors,
  withContributors,
} from "@openmapx/integration-framework";
import type { WeatherProvider } from "@openmapx/provider-kit/weather";

/**
 * The sources a provider answers from. The member comes from installed code
 * the registrar does not shape-check, so a malformed value counts as absent
 * rather than failing every request of the domain. An empty list counts as
 * absent too: every source of an empty list is disallowed vacuously.
 */
function sourcesOf(provider: WeatherProvider): readonly string[] {
  const declared: unknown = provider.sourceIds;
  const ids = Array.isArray(declared)
    ? declared.filter((id): id is string => typeof id === "string")
    : [];
  return ids.length > 0 ? ids : [provider.id];
}

export function createWeatherOrchestrator(ctx: HostIntegrationContext) {
  // Select before dispatch. Never change recipients after a request.
  async function eligibleProviders() {
    const [disallowedSources, disallowedIntegrations] = await Promise.all([
      ctx.getDisallowedSourceIds?.() ?? new Set<string>(),
      ctx.getDisallowedIntegrationIds?.() ?? new Set<string>(),
    ]);
    return collectOrderedProviders<WeatherProvider>(ctx, "weather").filter(
      ({ provider, integrationId }) =>
        !disallowedIntegrations.has(integrationId) &&
        !sourcesOf(provider).every((id) => disallowedSources.has(id)),
    );
  }

  async function getCurrentWeather(
    coords: LngLat,
    options?: WeatherOptions,
  ): Promise<WeatherResponse | null> {
    for (const { provider, integrationId } of await eligibleProviders()) {
      try {
        // The response may identify a
        // runtime feed only after awaiting, so retain the exact lookup now.
        const catalogue = captureIntegrationContributorCatalogue(ctx, "weather");
        const response = await provider.getCurrentWeather(coords, options);
        // An adapter may identify its serving feed only in the response.
        if (response.source && (await ctx.getDisallowedSourceIds?.())?.has(response.source)) break;
        const resolved = resolveCapturedContributors(catalogue, integrationId, {
          contributors: response.contributors,
          sourceIds: [response.source],
        });
        const contributors = provider.changesSourceData
          ? asModifiedContributors(resolved)
          : resolved;
        return withContributors(response, contributors);
      } catch {
        break;
      }
    }
    return null;
  }

  async function getHourlyForecast(
    coords: LngLat,
    hours: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<HourlyForecastPoint>> {
    for (const { provider, integrationId } of await eligibleProviders()) {
      if (!provider.getHourlyForecast) continue;
      try {
        const catalogue = captureIntegrationContributorCatalogue(ctx, "weather");
        const response = await provider.getHourlyForecast(coords, hours, options);
        // An adapter may identify its serving feed only in the response.
        if (response.source && (await ctx.getDisallowedSourceIds?.())?.has(response.source)) break;
        return captureForecast(response, catalogue, integrationId, provider.changesSourceData);
      } catch {
        break;
      }
    }
    return { source: null, points: [], contributors: [] };
  }

  async function getDailyForecast(
    coords: LngLat,
    days: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<DailyForecastPoint>> {
    for (const { provider, integrationId } of await eligibleProviders()) {
      if (!provider.getDailyForecast) continue;
      try {
        const catalogue = captureIntegrationContributorCatalogue(ctx, "weather");
        const response = await provider.getDailyForecast(coords, days, options);
        if (response.source && (await ctx.getDisallowedSourceIds?.())?.has(response.source)) break;
        return captureForecast(response, catalogue, integrationId, provider.changesSourceData);
      } catch {
        break;
      }
    }
    return { source: null, points: [], contributors: [] };
  }

  function captureForecast<T extends ContributingRecord>(
    response: WeatherForecastResponse<T>,
    catalogue: ReturnType<typeof captureIntegrationContributorCatalogue>,
    integrationId: string,
    changesSourceData = false,
  ): WeatherForecastResponse<T> {
    const resolved = resolveCapturedContributors(catalogue, integrationId, {
      contributors: response.contributors,
      sourceIds: response.source === null ? [] : [response.source],
    });
    const points = response.points.map((point) => {
      const contributors = captureResultContributors(point, resolved);
      return withContributors(
        point,
        changesSourceData ? asModifiedContributors(contributors) : contributors,
      );
    });
    return withContributors({ ...response, points }, contributorsForRecords(points));
  }

  return { getCurrentWeather, getHourlyForecast, getDailyForecast };
}
