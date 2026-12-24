"use client";

import {
  apiClient,
  bearingBetween,
  escapeHtml,
  formatArea,
  formatDuration,
  formatMeasurementDistance,
  formatRelativeTime,
  haversineDistance,
  isApiClientError,
  localizedTextFor,
  runOverlayTransaction,
  sanitizeUrl,
  selectActiveAlert,
  setOverlayLayerVisible,
  useDebouncedCallback,
  useOverlayExclusion,
  useOverlayVisibilitySetter,
} from "@openmapx/core";
import {
  contributorKey,
  dataSourceToAttribution,
  parseContributors,
  readCapturedContributors,
  serializeContributors,
  snapshotContributors,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";
import type { WebSdk } from "@openmapx/web-sdk";
import { useLocale } from "next-intl";
import { createElement } from "react";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import Dialog from "@/integration-api/components/Dialog";
import { FilterChip } from "@/integration-api/components/FilterChip";
import { LocationMinimap } from "@/integration-api/components/LocationMinimap";
import { MapControlButton } from "@/integration-api/components/MapControlButton";
import { PopupCard } from "@/integration-api/components/PopupCard";
import { createHeatmapPaint } from "@/integration-api/map/heatmapLayer";
import { retainInteractiveLayers } from "@/integration-api/map/interactiveLayers";
import {
  addLayerInSlot,
  MAP_LAYER_SLOTS,
  moveLayerToSlot,
  removeSlottedLayers,
} from "@/integration-api/map/layerStack";
import { findVectorLineReference, setLayerVisibility } from "@/integration-api/map/layerStyleUtils";
import {
  getMapClickOwner,
  registerCustomMapHitTester,
} from "@/integration-api/map/mapClickOwnership";
import {
  registerMapOverlayInteraction,
  removeMapOverlayPopup,
  replaceMapOverlayPopup,
} from "@/integration-api/map/mapInteractionArbiter";
import { EMPTY_FEATURE_COLLECTION } from "@/integration-api/map/mapLayerGroup";
import { buildPopup } from "@/integration-api/map/popup";
import { buildPopupCard } from "@/integration-api/map/popupCard";
import { renderPopupCredits } from "@/integration-api/map/popupCredits";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import {
  useMapOverlayInteraction,
  useMapOverlayPopup,
} from "@/integration-api/map/useMapOverlayInteraction";
import { useSlottedLayersCleanup } from "@/integration-api/map/useSlottedLayersCleanup";
import { useStyleSyncedLayer } from "@/integration-api/map/useStyleSyncedLayer";
import {
  LegendChoice,
  LegendFilters,
  LegendKey,
  LegendScale,
  LegendSection,
  LegendStatus,
  LegendSwitch,
} from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { useOverlayMinZoom } from "@/integration-api/overlay/overlayZoomGate";
import { addAttributedRasterSource } from "@/integration-api/overlay/rasterMapContribution";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { useMarkerMapAttributions } from "@/integration-api/overlay/useMarkerMapAttributions";
import {
  useOverlayLayerVisible,
  useOverlayPanelOpen,
  useOverlaySetLayerVisible,
} from "@/integration-api/overlay/useOverlayStoreState";
import { useRasterMapAttributions } from "@/integration-api/overlay/useRasterMapAttributions";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import {
  BRAND,
  BRAND_HEX,
  BRAND_LIGHT,
  PRIMARY_BLUE,
  PRIMARY_BLUE_HEX,
  RADIUS,
} from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import {
  mobileFullScreenDialogPaperSx,
  useFullScreenOnMobile,
} from "@/integration-api/runtime/useFullScreenOnMobile";
import {
  integrationDatabaseName,
  useIntegrationStorage,
} from "@/integration-api/runtime/useIntegrationStorage";
import { useIntegrationTranslations } from "@/integration-api/runtime/useIntegrationTranslations";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { appLocale } from "@/lib/appLocale";
import { createInstalledOverlayStore } from "./installedOverlayStores";
import { usePanel } from "./integrationPanels";
import { registerInstalledMapClickMode } from "./mapClickModeScope";
import { PanelHeader } from "./PanelHeader";
import {
  defineWebIntegration,
  useApiBase,
  useAssetUrl,
  useCurrentLocation,
  useDeviceCapabilities,
  useInstalledMap,
  useIntegrationFetch,
  useIntegrationId,
  useMapIds,
  useMapLayerGroup,
  useMapView,
  useNavIncidents,
  useNavigationActive,
  useNavigationProgress,
  useSelectedPlace,
  useUnits,
  useUserLocation,
  useVoiceInput,
  useWakeLock,
} from "./webSdkHooks";

/**
 * The app's API client reduced to the methods the contract names. The client
 * itself also carries native-download and connection targets that installed
 * code has no use for.
 */
const installedApiClient: WebSdk["apiClient"] = Object.freeze({
  request: apiClient.request.bind(apiClient),
  get: apiClient.get.bind(apiClient),
  getOptional: apiClient.getOptional.bind(apiClient),
  post: apiClient.post.bind(apiClient),
  patch: apiClient.patch.bind(apiClient),
  put: apiClient.put.bind(apiClient),
  delete: apiClient.delete.bind(apiClient),
});

/**
 * The object behind every import of `@openmapx/web-sdk` in an installed
 * bundle. `satisfies` keeps it assignable to the published contract, so a host
 * change that would break authors fails the type check here.
 */
export const webSdkHost = Object.freeze({
  defineWebIntegration,

  useIntegrationId,
  useApiBase,
  useAssetUrl,
  useIntegrationFetch,
  apiClient: installedApiClient,
  isApiClientError,
  useIntegrationStorage,
  integrationDatabaseName,

  useTranslations: useIntegrationTranslations,
  useLocale,

  useDateTimeFormat,
  formatDuration,
  formatRelativeTime,
  formatArea: (squareMetres, system = "metric") => formatArea(squareMetres, system, appLocale()),
  formatMeasurementDistance: (metres, system = "metric") =>
    formatMeasurementDistance(metres, system, appLocale()),
  localizedTextFor,
  useUnits,

  BRAND,
  BRAND_LIGHT,
  RADIUS,
  PRIMARY_BLUE,
  PRIMARY_BLUE_HEX,
  BRAND_HEX,
  Dialog,
  AttributionStrip: (props) =>
    createElement(AttributionStrip, {
      ...props,
      provenanceDisplay: props.provenanceDisplay ?? "chips",
    }),
  LocationMinimap,
  MapControlButton,
  FilterChip,
  useFullScreenOnMobile,
  mobileFullScreenDialogPaperSx,

  useMap: useInstalledMap,
  useMapIds,
  useMapLayerGroup,
  EMPTY_FEATURE_COLLECTION,
  MAP_LAYER_SLOTS,
  useGeoJsonSourceDataBridge,
  useStyleSyncedLayer,
  useSlottedLayersCleanup,
  subscribeStyleLoaded,
  addLayerInSlot,
  moveLayerToSlot,
  removeSlottedLayers,
  setLayerVisibility,
  findVectorLineReference,
  createHeatmapPaint,
  useMapView,
  useUserLocation,

  useMapOverlayInteraction,
  useMapOverlayPopup,
  registerMapOverlayInteraction,
  replaceMapOverlayPopup,
  removeMapOverlayPopup,
  registerMapClickMode: registerInstalledMapClickMode,
  getMapClickOwner,
  registerCustomMapHitTester,
  registerInteractiveLayers: retainInteractiveLayers,
  buildPopupCard,
  buildPopup,
  PopupCard,
  buildPopupCreditsHtml: (receipts, options) =>
    renderPopupCredits(receipts, options ?? {}, "chips"),
  usePopupCreditOptions,
  escapeHtml,
  sanitizeUrl,

  createOverlayStore: createInstalledOverlayStore,
  useOverlayExclusion,
  useOverlayVisibilitySetter,
  // The record lists the excluded overlays' state too; installed code gets nothing back.
  setOverlayLayerVisible: (overlayId, visible, origin) => {
    setOverlayLayerVisible(overlayId, visible, origin);
  },
  runOverlayTransaction: (overlayId, desired, origin) => {
    runOverlayTransaction(overlayId, desired, origin);
  },
  useOverlayLayerVisible,
  useOverlayPanelOpen,
  useOverlaySetLayerVisible,
  useOverlayMinZoom,
  OverlayLegend,
  LegendSection,
  LegendSwitch,
  LegendChoice,
  LegendFilters,
  LegendScale,
  LegendKey,
  LegendStatus,

  useRenderedMapAttributions,
  useRasterMapAttributions,
  addAttributedRasterSource,
  useMarkerMapAttributions,
  useMapAttributions,
  useContributorResolver,
  dataSourceToAttribution,
  withFeatureContributors,
  snapshotContributors,
  readCapturedContributors,
  parseContributors,
  serializeContributors,
  contributorKey,

  usePanel,
  PanelHeader,

  useNavigationActive,
  useNavigationProgress,
  useNavIncidents,
  selectActiveAlert,
  useSelectedPlace,
  haversineDistance,
  bearingBetween,
  useDebouncedCallback,

  useDeviceCapabilities,
  useCurrentLocation,
  useVoiceInput,
  useWakeLock,
} satisfies WebSdk);
