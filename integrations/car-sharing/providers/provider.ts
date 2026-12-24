/**
 * Car Sharing data source provider.
 * Combines GBFS car feeds + registered regional car-sharing clients.
 */

import type { BoundingBox, DataSourceMeta } from "@openmapx/core";
import { CATEGORY_FILTERS } from "@openmapx/core";
import type { IntegrationDataSource } from "@openmapx/integration-framework";
import {
  createSharedMobilityContributorResolver,
  createSharedMobilityProvider,
  type SharedMobilityProviderConfig,
} from "@openmapx/integration-framework/shared-mobility-provider";
import type {
  SharedMobilityStation,
  VehicleFormFactor,
} from "@openmapx/mobility-core/shared-mobility";
import type { SharedMobilityRuntime } from "@openmapx/mobility-core/shared-mobility-runtime";
import { mergeRegionalStations } from "./merge-stations.js";

const META: DataSourceMeta = {
  minZoom: 12,
  markerStyle: {
    type: "icon",
    variantColors: {
      available: "#2196F3",
      full: "#FF9800",
      empty: "#F44336",
      inactive: "#9E9E9E",
    },
    defaultColor: "#2196F3",
    inactiveOpacity: 0.5,
    iconPath:
      "M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16m11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5M5 11l1.5-4.5h11L19 11z",
  },
  showResultsList: true,
  placeCategory: "Car Sharing Station",
  placeCategoryRaw: "car_sharing",
  osmFilters: CATEGORY_FILTERS.car_sharing,
};

const CAR_FORM_FACTORS = new Set<VehicleFormFactor>(["car"]);

export function createCarSharingProvider(options: {
  runtime: SharedMobilityRuntime;
  canSupply?: SharedMobilityProviderConfig["canSupply"];
  dataSources: IntegrationDataSource[];
  searchRegionalClients(bbox: BoundingBox): Promise<SharedMobilityStation[]>;
}) {
  const resolveContributors = createSharedMobilityContributorResolver(options.dataSources);
  const loadCarInventory = (bbox: BoundingBox) =>
    options.runtime.orchestrate(bbox, {
      category: "car",
      resolveContributors,
      motisFormFactors: ["car"],
      adapters: [
        {
          id: "direct-gbfs",
          fetch: (bounds) => options.runtime.fetchGbfsData(bounds, CAR_FORM_FACTORS),
        },
        {
          id: "swiss-gbfs",
          fetch: (bounds) =>
            options.runtime.fetchSwissSharedMobilityDataForBbox(bounds, CAR_FORM_FACTORS),
        },
        {
          id: "regional",
          fetch: async (bounds) => ({
            stations: mergeRegionalStations(await options.searchRegionalClients(bounds)),
            vehicles: [],
          }),
        },
      ],
    });

  return createSharedMobilityProvider({
    id: "car-sharing",
    meta: META,
    formFactors: CAR_FORM_FACTORS,
    searchCacheTtl: 300,
    detailCacheTtl: 300,
    mapContextCacheTtl: 300,
    detailStore: { ttlSeconds: 900, maxL1Items: 3_000 },
    cache: options.runtime.cache,
    dataSources: options.dataSources,
    runtime: options.runtime,
    canSupply: options.canSupply,
    loadInventory: loadCarInventory,
  });
}
