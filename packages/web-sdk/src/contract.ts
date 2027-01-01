import type { DialogProps } from "@mui/material/Dialog";
import type { SxProps, Theme } from "@mui/material/styles";
import type { Attribution } from "@openmapx/extension-contracts/attribution";
import type {
  ContributingRecord,
  contributorKey,
  dataSourceToAttribution,
  parseContributors,
  readCapturedContributors,
  serializeContributors,
  snapshotContributors,
  withFeatureContributors,
} from "@openmapx/extension-contracts/contributors";
import type { AttributionLogo, AttributionSurface } from "@openmapx/extension-contracts/licensing";
import type { FeatureCollection, Geometry } from "geojson";
import type * as maplibregl from "maplibre-gl";
import type { ComponentType, DependencyList, ReactElement, ReactNode, RefObject } from "react";

export type { Attribution, AttributionLogo, AttributionSurface, ContributingRecord };

/** `[longitude, latitude]` in WGS84 degrees. */
export type LngLat = [number, number];

/**
 * One `sx` style object: neither an array nor a theme callback, so it may be an
 * element of an `sx` array. MUI calls this `SystemStyleObject`, which lives in
 * `@mui/system`; deriving it here keeps that package out of an author's install.
 */
export type SxStyleObject = Exclude<
  SxProps<Theme>,
  readonly unknown[] | ((...args: never[]) => unknown)
>;

/** What an installed bundle's default export provides; every slot is optional. */
export interface WebIntegrationModule {
  mapLayer?: ComponentType;
  legend?: ComponentType;
  panel?: ComponentType<PanelProps>;
  /**
   * A button in the map controls stack, between the voice toggle and "My
   * location", while browsing and while navigating. It takes no props and
   * renders exactly one `MapControlButton`, or `null` when it does not apply
   * (it checks `useNavigationActive()` itself). The host adds no wrapper, so
   * anything else it renders becomes an item of the stack and upsets the
   * stack's measurements; a dialog it opens must be portalled, as MUI's
   * `Dialog` is. Panels do not open while the user navigates (`usePanel`).
   */
  mapControl?: ComponentType;
}

/**
 * Small values an integration keeps in this browser, under its own key
 * prefix: per browser, shared by every account that signs in there, kept
 * across sign-out and cleared when an account is deleted in this browser.
 */
export interface IntegrationStorage {
  get: (name: string) => string | null;
  set: (name: string, value: string) => void;
  remove: (name: string) => void;
}

/** What the host passes to a `panel` component. */
export interface PanelProps {
  /** The value last passed to `usePanel().open`; the host does not interpret it. */
  params: unknown;
  /** Closes this panel. */
  close: () => void;
}

/** Opens and closes the panel of the integration whose slot component asks. */
export interface PanelControls {
  /** False while the user navigates, whatever was opened before. */
  isOpen: boolean;
  /**
   * Opens the panel in the sidebar, or the bottom sheet on a phone, replacing
   * whatever sidebar was open; called again while open, it hands the panel new
   * params. Does nothing when the panel crashed earlier in the session, or
   * while the user navigates.
   */
  open: (params?: unknown) => void;
  close: () => void;
}

export type UnitSystem = "metric" | "imperial";
export type TemperatureUnit = "celsius" | "fahrenheit";
export type WindSpeedUnit = "kmh" | "mph" | "ms" | "knots";

export interface Units {
  unitSystem: UnitSystem;
  temperatureUnit: TemperatureUnit;
  windSpeedUnit: WindSpeedUnit;
}

/** Text in several languages; the first entry is the publisher's own. */
export type LocalizedText = { lang: string; text: string }[];

/** ICU arguments for a message. */
export type TranslationValues = Record<string, string | number | Date>;

/** Arguments for `rich`: a tag's value renders the tag's content. */
export type RichTranslationValues = Record<
  string,
  string | number | Date | ((chunks: ReactNode) => ReactNode)
>;

/**
 * Resolves keys of the integration's `messages/<locale>.json` (the current
 * locale when shipped, otherwise English), relative to the namespace it was
 * created for.
 */
export interface Translator {
  (key: string, values?: TranslationValues): string;
  rich: (key: string, values?: RichTranslationValues) => ReactNode;
  has: (key: string) => boolean;
}

export interface RelativeTimeOptions {
  locale?: string;
  /** Reference instant "now" is measured from. Defaults to `Date.now()`. */
  now?: number;
}

interface DateTimeFormatOptions {
  /** IANA time zone (e.g. a station's local zone); defaults to the runtime zone. */
  timeZone?: string;
}

interface ClockTimeFormatOptions extends DateTimeFormatOptions {
  /** Include seconds. */
  seconds?: boolean;
}

export interface DateTimeFormatters {
  /** Short wall-clock time (hour + minute) per the user's time-format preference. */
  time: (value: string | number | Date, opts?: ClockTimeFormatOptions) => string;
  /** Numeric calendar date per the user's date-format preference. */
  date: (value: string | number | Date, opts?: DateTimeFormatOptions) => string;
  /** Date followed by time, both per preference. */
  dateTime: (value: string | number | Date, opts?: DateTimeFormatOptions) => string;
  /** Locale-aware relative time (e.g. "5 minutes ago" / "vor 5 Minuten"). */
  relative: (value: string | number | Date) => string;
  /** Relative wording within the last day, the date and time per preference after that. */
  recent: (value: string | number | Date) => string;
}

/**
 * Query parameters for a GET. A list value is sent as one repeated parameter
 * per item (`k=a&k=b`).
 */
export type ApiQueryParams = Readonly<Record<string, string | readonly string[]>>;

export interface ApiRequestOptions {
  signal?: AbortSignal;
  /** Abort after this many milliseconds. Omitted means no client-side deadline. */
  timeoutMs?: number;
  /** Additional per-request headers (for example an idempotency key). */
  headers?: HeadersInit;
  cache?: RequestCache;
}

export interface ApiReadOptions extends ApiRequestOptions {
  /** Success body ceiling in bytes; defaults to 8 MiB. A larger body is refused. */
  maxBytes?: number;
}

export interface ApiResponseOptions extends ApiRequestOptions {
  /** `all` passes every response to the consumer instead of failing on an error status. */
  acceptedStatuses?: readonly number[] | "all";
  expectedRequestMediaType?: "application/octet-stream";
}

/** The OpenMapX API client, bound to the instance's API origin and session. */
export interface ApiClient {
  request: <T>(
    path: string,
    init: RequestInit,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
    options?: ApiResponseOptions,
  ) => Promise<T>;
  get: <T>(path: string, params?: ApiQueryParams, options?: ApiReadOptions) => Promise<T>;
  /** Like `get`, but resolves to `null` when the server answers 204 No Content. */
  getOptional: <T>(
    path: string,
    params?: ApiQueryParams,
    options?: ApiReadOptions,
  ) => Promise<T | null>;
  post: <T>(path: string, body: unknown, options?: ApiReadOptions) => Promise<T>;
  patch: <T>(path: string, body: unknown, options?: ApiReadOptions) => Promise<T>;
  put: <T>(path: string, body: unknown, options?: ApiReadOptions) => Promise<T>;
  delete: <T = void>(path: string, options?: ApiReadOptions) => Promise<T>;
}

/**
 * A failed API request. The parsed error body is in the non-enumerable
 * `payload`, so logging or spreading the error never carries it along.
 */
export interface ApiClientError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly payload: unknown;
}

export type MapBounds = [[number, number], [number, number]];
export type InnerPadding = number | maplibregl.PaddingOptions;

export interface FitBoundsOptions {
  duration?: number;
  maxZoom?: number;
  /** Frame at this bearing; omitted keeps whichever one the map is on. */
  bearing?: number;
  /** Land at this pitch; omitted keeps whichever one the map is on. */
  pitch?: number;
}

export interface MapContextValue {
  mapRef: RefObject<maplibregl.Map | null>;
  mapReady: boolean;
  /** Increments on each style load; include it in effect dependencies to re-add layers after a style swap. */
  styleVersion: number;
  flyTo: (center: LngLat, zoom?: number, motion?: { duration?: number }) => void;
  /**
   * Frames `bounds` in the visible viewport. `padding` is breathing room inside
   * the visible area; panels, sheets and navigation chrome are accounted for.
   */
  fitBounds: (bounds: MapBounds, padding?: InnerPadding, options?: FitBoundsOptions) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetBearing: () => void;
}

export interface MapView {
  center: LngLat;
  zoom: number;
  bearing: number;
  pitch: number;
}

/**
 * The bottom-to-top slots a layer declares instead of ordering itself with
 * `moveLayer`. `basemap-symbols` stands for the base style's first label
 * layer: slots below it sit under the base labels, slots above it over them.
 */
export type MapLayerSlot =
  | "base-raster"
  | "raster-overlays"
  | "area-overlays"
  | "overlay-lines"
  | "traffic-flow"
  | "route-alt"
  | "route-active"
  | "route-congestion"
  | "scene-3d"
  | "route-ghost"
  | "conditions-lines"
  | "overlay-points"
  | "overlay-heat"
  | "overlay-markers"
  | "basemap-symbols"
  | "route-markers"
  | "nav-top";

/** The subset of the MapLibre map that layer ordering drives. */
export interface StackMap {
  getLayersOrder: () => string[];
  getLayer: (id: string) => { type: string } | undefined;
  moveLayer: (id: string, beforeId?: string) => unknown;
}

export interface VectorLineReference {
  source: string;
  sourceLayer: string;
}

export type GeoJsonSourceData = Parameters<maplibregl.GeoJSONSource["setData"]>[0];

export interface GeoJsonSourceDataEntry {
  sourceId: string;
  data: GeoJsonSourceData;
  /** Optional incremental update; `data` remains the replayable full state. */
  update?: maplibregl.GeoJSONSourceDiff;
}

export type GeoJsonSourceDataApplyResult =
  | { status: "applied" }
  | { status: "waiting"; missingSourceIds: string[] }
  | {
      status: "incompatible";
      incompatibleSources: Array<{ sourceId: string; sourceType: string }>;
      missingSourceIds: string[];
    };

export interface GeoJsonSourceDataRequest {
  signal: AbortSignal;
  /** True only while this request may publish data to the visible overlay. */
  isCurrent: () => boolean;
  /** True until a newer request starts or the hook unmounts, including after a hide abort. */
  isLatest: () => boolean;
  cancel: () => void;
}

export interface GeoJsonSourceDataBridgeHandle {
  publish: (entries: readonly GeoJsonSourceDataEntry[]) => GeoJsonSourceDataApplyResult | undefined;
  apply: () => GeoJsonSourceDataApplyResult | undefined;
  /** Clear currently mounted sources without retaining data while hidden. */
  reset: (entries: readonly GeoJsonSourceDataEntry[]) => void;
  clear: (sourceIds?: readonly string[]) => void;
  /** Start a latest-wins request that is aborted on replacement, hide or unmount. */
  beginRequest: () => GeoJsonSourceDataRequest;
}

export interface SlottedLayersToRemove {
  layerIds: readonly string[];
  sourceIds?: readonly string[];
}

/** A layer spec plus the slot that decides its depth. */
export type SlottedLayer = maplibregl.AddLayerObject & {
  slot: MapLayerSlot;
  order?: number;
};

/**
 * Everything one component draws, as data. A GeoJSON source carries its
 * `data`, so a style swap rebuilds it with the last published features. An
 * image loader runs once per style while the image is absent.
 */
export interface MapLayerGroup {
  sources: Record<string, maplibregl.SourceSpecification>;
  layers: SlottedLayer[];
  images?: Record<string, (map: maplibregl.Map) => void>;
}

/**
 * The integration's MapLibre ids. Source, layer and image ids are shared by
 * everything on the map, so an installed integration's ids start with
 * `ext:<integration id>:`; each method returns the prefix followed by `name`.
 */
export interface MapIds {
  prefix: string;
  source: (name: string) => string;
  layer: (name: string) => string;
  image: (name: string) => string;
}

export interface MapOverlayInteractionEvent {
  event: maplibregl.MapMouseEvent;
  features: maplibregl.MapGeoJSONFeature[];
}

export interface MapOverlayInteractionRegistration {
  /** Stable owner id, used to unregister exactly one overlay; two mounted overlays must not share one. */
  id: string;
  /** MapLibre layers owned by this overlay, in its preferred hit-test order. */
  layerIds: readonly string[];
  /** Larger values win when several registered overlays have a rendered hit. */
  priority: number;
  /**
   * Opens what was clicked. Without it the overlay only shows the pointer
   * cursor over its layers, for features another handler opens, and its layers
   * stay out of the interactive registry.
   */
  onClick?: (event: MapOverlayInteractionEvent) => void;
  /**
   * Called on every pointer move with the features under the pointer when this
   * overlay owns the hover, and with `null` when it does not: the pointer is
   * off its layers, a higher-priority overlay owns it, or the pointer left the
   * map. The pointer event comes along while the pointer is over the map.
   */
  onHover?: (
    features: maplibregl.MapGeoJSONFeature[] | null,
    event?: maplibregl.MapMouseEvent,
  ) => void;
  /**
   * Whether this overlay has content under the point, for content MapLibre
   * cannot query, such as a custom 3D layer. It replaces the rendered-feature
   * lookup, and a hit reports no features.
   */
  hitTest?: (point: maplibregl.Point) => boolean;
}

export interface MapOverlayInteractionOptions extends MapOverlayInteractionRegistration {
  /** Registers only while true, e.g. while the layers are drawn. Defaults to true. */
  enabled?: boolean;
}

/** Point in map canvas pixels, as on a MapLibre mouse event. */
export interface CanvasPoint {
  x: number;
  y: number;
}

/**
 * A single row in an overlay popup card. `format: "label"` humanizes enum-like
 * values; `variant` picks a compact `chip`, a full-width `block` or a
 * label/value `row`.
 */
export interface PopupCardRow {
  field: string;
  label?: string;
  labelKey?: string;
  format?: "text" | "number" | "date" | "label";
  variant?: "row" | "chip" | "block";
}

/** Code-defined spec for an overlay popup card, rendered with `buildPopupCard`. */
export interface PopupCardSpec {
  titleField: string;
  /** Field whose value (minor|moderate|major|critical|unknown) selects a coloured severity badge. */
  severityField?: string;
  /** Optional field containing the localized text for the severity badge. */
  severityLabelField?: string;
  /** Field holding a source credit, a string or `{ provider, license }`, shown as a muted footer. */
  attributionField?: string;
  rows?: PopupCardRow[];
}

/** How strongly a tag speaks: a notice role, or a severity from `minor` to `critical`. */
export type PopupTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "error"
  | "minor"
  | "moderate"
  | "major"
  | "critical";

export interface PopupTag {
  text: string;
  /** Defaults to `neutral`. */
  tone?: PopupTone;
  /** A colour of the map, shown as a dot before the text, never as the text's own colour. */
  color?: string;
}

/**
 * What a map popup says. Every text is plain text, already translated and
 * formatted; the popup escapes it. Parts left out take no room.
 */
export interface PopupContent {
  title: string;
  /** A short value that leads the popup, such as a magnitude or a line's name. */
  figure?: { text: string; color?: string };
  /** One quiet line under the title. */
  subtitle?: string;
  tags?: readonly PopupTag[];
  /** Facts with a name each. */
  rows?: readonly { label: string; value: string }[];
  /** Facts that need no name, one quiet line each. */
  facts?: readonly string[];
  /** The source's own words; long text scrolls inside the popup. */
  text?: string;
  /** Caveats, in small print. */
  notes?: readonly string[];
  /** Pages about this feature. Links that are not `http(s)` are left out. */
  links?: readonly { label: string; href: string }[];
}

export interface PopupCardProps extends PopupContent {
  /** Shown after the content, such as an `AttributionStrip`. */
  children?: ReactNode;
}

/** Localised wording a credit presentation adds to a receipt's own. */
export interface AttributionLabels {
  /** Said beside the credit of data that was changed from its source (`Attribution.modified`). */
  modified: string;
}

export interface PopupCreditsOptions {
  /** The viewer's wording for what presentations add, e.g. "data modified". */
  labels?: AttributionLabels;
  /** The actual context of the credited data; a popup describes content by default. */
  surface?: AttributionSurface;
  /** Picks the dark variant of required logos. */
  dark?: boolean;
  /** Names the disclosure of complete credits ("Credits"), as on panels. */
  detailsLabel?: string;
  /** Names a bare source URL inside a complete credit ("Source"). */
  sourceLinkLabel?: string;
  /**
   * Resolves the logos credits name, including the logo a source's integration
   * ships under its `assets/`; `usePopupCreditOptions` supplies it. Without it
   * only the host's own logos show.
   */
  logoAssets?: (ref: AttributionLogoRef) => AttributionLogoAsset | undefined;
}

/** A logo a credit names: a host logo, or `source:<sourceId>` for a source's own. */
export type AttributionLogoRef = AttributionLogo | `source:${string}`;

/** A resolved credit logo; the host builds `src` from its own files. */
export interface AttributionLogoAsset {
  src: string;
  darkSrc?: string;
  name: string;
  href: string;
}

/** The state every overlay store holds, whatever it adds. */
export interface OverlayStoreBase {
  panelOpen: boolean;
  layerVisible: boolean;
  /** Bumped by every direct open, close or visibility change, not by automation. */
  userRevision: number;
  openPanel: () => void;
  closePanel: () => void;
  setLayerVisible: (visible: boolean) => void;
}

/** A store hook: call it with a selector inside components, or use its methods outside. */
export interface OverlayStore<T> {
  (): T;
  <U>(selector: (state: T) => U): U;
  getState: () => T;
  getInitialState: () => T;
  setState: (partial: T | Partial<T> | ((state: T) => T | Partial<T>), replace?: false) => void;
  subscribe: (listener: (state: T, previousState: T) => void) => () => void;
}

export interface OverlayStoreConfig<
  TExtra extends Record<string, unknown>,
  TActions extends Record<string, (...args: never[]) => void>,
> {
  /** Registers the store under this overlay id so the host's overlay registry finds it. */
  overlayId?: string;
  extra: TExtra;
  actions?: (
    set: (
      partial:
        | Partial<OverlayStoreBase & TExtra>
        | ((state: OverlayStoreBase & TExtra) => Partial<OverlayStoreBase & TExtra>),
    ) => void,
    get: () => OverlayStoreBase & TExtra & TActions,
  ) => TActions;
  onClose?: () => Partial<TExtra>;
}

export type OverlayChangeOrigin =
  { kind: "user" } | { kind: "automation"; owner: string } | { kind: "system"; reason: string };

export interface OverlayLegendProps {
  /** Resolved title string (already translated by the caller). */
  title: string;
  /** When false the legend renders nothing. */
  panelOpen: boolean;
  /** Bound to the header toggle. */
  layerVisible: boolean;
  /** Drives the loading bar. */
  loading: boolean;
  /** Header toggle handler. */
  setLayerVisible: (visible: boolean) => void;
  /** Translated accessible label for the header toggle. */
  toggleAriaLabel: string;
  /** Swatches and controls rendered below the header. */
  children: ReactNode;
  /** Extra sx merged onto the card after the shell's own. */
  paperSx?: SxProps<Theme>;
  headerSx?: SxProps<Theme>;
  /** sx merged onto the title, for a dynamic title that has to be constrained. */
  titleSx?: SxProps<Theme>;
}

export interface FilterChipProps {
  label: string;
  selected: boolean;
  onClick: () => void;
  /** An icon, or a colour of the map shown as a dot. */
  icon?: ReactElement;
  color?: string;
  disabled?: boolean;
  /** Defaults to `medium`; legends use `small`. */
  size?: "small" | "medium";
}

/** A named group of controls or keys in a legend. */
export interface LegendSectionProps {
  label: string;
  children: ReactNode;
}

/** A part of the layer that can be shown or hidden. The whole row is the switch. */
export interface LegendSwitchProps {
  /** Accessible name when the action needs more context than the visible label. */
  ariaLabel?: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** Shown below the row while it is on, such as a colour key or a status. */
  children?: ReactNode;
}

export interface LegendOption<T extends string | number> {
  disabled?: boolean;
  value: T;
  label: string;
  /** A colour of the map, shown as a dot before the label. */
  color?: string;
  icon?: ReactElement;
}

/** One of several values: buttons for up to four options, a menu for more. */
export interface LegendChoiceProps<T extends string | number> {
  /** Use a menu even for a short list. */
  menu?: boolean;
  /** Optional action when pressing the selected button again. */
  onReselect?: () => void;
  label: string;
  value: T;
  options: readonly LegendOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
}

/** Any number of several values, as filter chips. */
export interface LegendFiltersProps<T extends string | number> {
  label: string;
  selected: readonly T[];
  options: readonly LegendOption<T>[];
  onToggle: (value: T) => void;
}

/** An ordered colour scale with its ticks underneath. */
export interface LegendScaleProps {
  label?: string;
  stops: readonly { color: string; label: string }[];
  /** `steps` for classes, `gradient` for a continuous value. Defaults to `steps`. */
  shape?: "steps" | "gradient";
}

export interface LegendKeyItem {
  label: string;
  color: string;
  /** How the map draws it. Defaults to `dot`. */
  shape?: "dot" | "ring" | "area" | "line" | "dashed" | "dashdot";
  /** Diameter when dot size represents a value. */
  size?: number;
  /** Use a dashed boundary around an area. */
  dashedOutline?: boolean;
  /** The outline of an area. */
  outline?: string;
  opacity?: number;
}

/** What the colours and shapes on the map mean. */
export interface LegendKeyProps {
  label?: string;
  items: readonly LegendKeyItem[];
}

/**
 * Why the map shows what it shows. The states have one wording in the whole
 * app; `children` replaces it where a layer has something more exact to say.
 */
export interface LegendStatusProps {
  state: "loading" | "unavailable" | "empty" | "zoom" | "partial" | "stale" | "updated";
  /** When the data was fetched, for `stale` and `updated`. */
  at?: string | number | Date | null;
  children?: ReactNode;
}

export interface RenderedMapAttributionOptions {
  /**
   * Trusted host certification: each group paints identical geometry with the
   * same captured receipts, and its alpha union covers that entire geometry.
   * Every member must be subscribed and live. Generic partial gradients must
   * instead split geometry. Never derive this certification from remote data.
   */
  complementaryGradientGroups?: readonly (readonly string[])[];
  layerContributors?: Readonly<Record<string, readonly Attribution[]>>;
  /** Proof for painted DOM or custom GPU content outside feature queries. Never supplied by remote data. */
  resolveCustomContributors?: () => readonly Attribution[];
  /** Conservative coverage: captured suppliers in renderable tiles, including offscreen portions. */
  resolveTileCoverageContributors?: () => readonly Attribution[];
  /**
   * Equal keys within one layer must resolve to identical receipts, including
   * absence. Include every input to the resolver. Scoped to one refresh, so
   * source or style updates and new closures cannot reuse stale results. Omit
   * to resolve every visible feature independently.
   */
  featureContributorKey?: (feature: maplibregl.MapGeoJSONFeature) => string | undefined;
  resolveFeatureContributors?: (
    feature: maplibregl.MapGeoJSONFeature,
  ) => readonly Attribution[] | undefined;
}

export interface RasterAttributionDescriptor {
  layerId: string;
  sourceId: string;
  contributors: readonly Attribution[];
}

/** Evidence an item carries about who supplied it. */
export interface ContributorEvidence {
  contributors?: unknown;
  sourceIds?: Iterable<string>;
}

/** A complete credit retained for the credits dialog. */
export interface AttributionDetail {
  html: string;
  links?: readonly { label: string; url: string }[];
  attribution?: Attribution;
}

/**
 * - `inline`: small chips inline with surrounding text.
 * - `panel-header`: top of a panel, with optional label and a divider underneath.
 * - `plain`: wrapping linked text for compact result headers.
 */
export type AttributionStripVariant = "inline" | "panel-header" | "plain";

export interface AttributionStripProps {
  attributions: Attribution[] | null | undefined;
  variant?: AttributionStripVariant;
  /** Visible label for `panel-header`, accessible label for `plain`. */
  label?: string;
  /** Link each chip to the source's own safe URL when present (default true). */
  navigable?: boolean;
  /** Limits optional provenance chips; mandatory notices always render. */
  maxVisible?: number;
  /** Keep optional provenance in the one-action dialog; required notices remain visible. */
  provenanceDisplay?: "chips" | "details";
  surface?: AttributionSurface;
  /** Keep required notices beside a widget when its provider requires adjacency. */
  keepVisibleWithContent?: boolean;
  additionalDetails?: readonly AttributionDetail[];
  additionalLogos?: readonly AttributionLogo[];
  /** Contextual contrast, for example white credits on an image. */
  color?: string;
}

export type LocationMinimapProps = {
  lng: number;
  lat: number;
  zoom?: number;
  sx?: SxProps<Theme>;
  /** Transfers credit placement to the caller, using the installed style receipt. */
  onCreditsChange?: (credits: readonly Attribution[]) => void;
} & (
  | {
      onClick: () => void;
      /** Accessible name of the minimap's click action. */
      clickLabel: string;
    }
  | { onClick?: undefined; clickLabel?: undefined }
);

export type RoadAlertType =
  | "traffic_incident"
  | "speed_camera"
  | "railway_crossing"
  | "stop"
  | "give_way"
  | "pedestrian_crossing"
  | "traffic_calming"
  | "tunnel";

export interface RoadAlert {
  /** Stable de-duplication and single-fire key. */
  id: string;
  type: RoadAlertType;
  coord: LngLat;
  /** Arc length of the alert along the active route, metres from the start. */
  alongMeters: number;
  /** Posted limit at a speed camera, km/h, when known. */
  speedLimitKmh?: number;
  approach?: { leadSec: number; minM: number; maxM: number };
}

export interface ActiveAlert {
  alert: RoadAlert;
  /** Distance ahead to the alert, metres. */
  distanceMeters: number;
  /** Whether a speed camera warrants an active warning; always true for other alerts. */
  warn: boolean;
}

export type RoadConditionSeverityLabel =
  "none" | "minor" | "moderate" | "major" | "critical" | "unknown";

/** A road-condition event projected onto the active route as an approach alert. */
export interface IncidentAlert extends RoadAlert, ContributingRecord {
  type: "traffic_incident";
  kind: string;
  eventType: string;
  severity: RoadConditionSeverityLabel;
  /** Where the situation came from; `crowd` marks a report a driver can vote on. */
  origin: "feed" | "crowd" | "federation" | "derived";
  headline?: LocalizedText;
  groupId?: string;
  /** Estimated delay in seconds, where the source reports it. */
  delaySeconds?: number;
  /** An effect in force at the evaluation instant closes the road to cars. */
  closesRoad: boolean;
  /** Somebody reported it and nobody confirmed it: show it as a report, never as a fact. */
  unconfirmed?: true;
  geometry: Geometry;
  approach: { leadSec: number; minM: number; maxM: number };
}

export interface NavigationProgress {
  alongMeters: number;
  speedMps: number;
}

/** A structural subset of the host's selected place. */
export interface SelectedPlace {
  id: string;
  name: string;
  address: string;
  coordinates: LngLat;
  category?: string;
}

export interface DeviceCapabilities {
  /** Inside the installed mobile app. */
  shell: boolean;
  pageGeolocation: boolean;
  pageMicrophone: boolean;
  pageNotifications: boolean;
  pageWakeLock: boolean;
}

export interface ForegroundFix {
  lat: number;
  lng: number;
  accuracy?: number;
  heading?: number;
  speed?: number;
  timestampMs: number;
}

export type ForegroundLocationResult =
  { status: "ok"; fix: ForegroundFix } | { status: "denied" | "unavailable" | "timeout" };

export type VoiceInputError =
  | "not-allowed"
  | "language-not-supported"
  | "no-speech"
  | "audio-capture"
  | "busy"
  | "unavailable"
  | "aborted"
  | "generic";

export interface VoiceInputCallbacks {
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onEnd: () => void;
  onError: (error: VoiceInputError) => void;
}

export interface VoiceInput {
  start: (locale: string, callbacks: VoiceInputCallbacks) => void;
  /** Ends listening and keeps the results that are still to arrive. */
  stop: () => void;
  /** Ends listening and drops undelivered results. */
  cancel: () => void;
}

/**
 * Everything `@openmapx/web-sdk` exports at run time. The OpenMapX web app
 * provides one object of this type; inside an installed bundle every import of
 * the package reads it.
 *
 * @hostImplemented
 */
export interface WebSdk {
  defineWebIntegration: <T extends WebIntegrationModule>(module: T) => T;

  useIntegrationId: () => string;
  /** `""` on the same origin, otherwise the API origin without a trailing slash. */
  useApiBase: () => string;
  /** `<files base>/assets/<path>`; the function throws when the integration ships no files. */
  useAssetUrl: () => (path: string) => string;
  /** Fetches `<api base>/api/integrations/<id><path>` with credentials; `path` starts with "/". */
  useIntegrationFetch: () => (path: string, init?: RequestInit) => Promise<Response>;
  apiClient: ApiClient;
  isApiClientError: (value: unknown) => value is ApiClientError;
  /**
   * The integration's `localStorage` values, under keys
   * `openmapx:ext:<id>:<name>`. `name` is a kebab-case slug; anything else
   * throws "Invalid storage name". When the browser refuses storage, `get`
   * returns `null` and `set` and `remove` do nothing. Storage is per browser,
   * not per account: every account that signs in to this browser shares it,
   * and it is kept across sign-out, so do not keep one account's data in it.
   * It is cleared when an account is deleted in this browser.
   */
  useIntegrationStorage: () => IntegrationStorage;
  /**
   * `openmapx:ext:<id>`: the name of the integration's one IndexedDB database,
   * whose object stores are its own. Like the rest of the integration's
   * storage it is per browser, shared by every account that signs in there
   * and kept across sign-out; it is deleted when an account is deleted in
   * this browser. Close the connection when it receives `versionchange`:
   * the deletion runs while the integration may still be mounted, and an
   * open connection blocks it.
   */
  integrationDatabaseName: (integrationId: string) => string;

  /** The integration's own messages, or the `namespace` inside them. */
  useTranslations: (namespace?: string) => Translator;
  useLocale: () => string;

  useDateTimeFormat: () => DateTimeFormatters;
  formatDuration: (seconds: number, locale: string) => string;
  formatRelativeTime: (value: string | number | Date, options?: RelativeTimeOptions) => string;
  formatArea: (squareMetres: number, system?: UnitSystem) => string;
  formatMeasurementDistance: (metres: number, system?: UnitSystem) => string;
  /** The entry in `locale`, else in its base language, else the publisher's own. */
  localizedTextFor: (text: LocalizedText | undefined, locale: string) => string | undefined;
  useUnits: () => Units;

  BRAND: string;
  BRAND_LIGHT: string;
  /**
   * The corner shapes, as values for `borderRadius`: `small` for swatches and
   * badges, `field` for inputs and photos, `card` for popups and notices,
   * `surface` for dialogs, `full` for buttons and chips.
   */
  RADIUS: Readonly<Record<"small" | "field" | "card" | "surface" | "full", string>>;
  PRIMARY_BLUE: string;
  /** Raw colours for contexts without CSS variables, such as MapLibre paint. */
  PRIMARY_BLUE_HEX: string;
  BRAND_HEX: string;
  /** MUI's Dialog, closed by the system Back gesture the way Escape closes it. */
  Dialog: (props: DialogProps) => ReactNode;
  AttributionStrip: (props: AttributionStripProps) => ReactNode;
  LocationMinimap: (props: LocationMinimapProps) => ReactNode;
  /**
   * The one button a `mapControl` component renders, built like the stack's
   * own buttons. `children` is its icon, at `fontSize: 18` like the
   * neighbouring controls' icons (an MUI icon's default 24 px looks larger
   * beside them; while navigating the stack sizes every icon itself). A
   * dialog it opens is portalled.
   */
  MapControlButton: (props: { label: string; onClick(): void; children: ReactNode }) => ReactNode;
  /** A chip that is on or off, with its state announced. */
  FilterChip: (props: FilterChipProps) => ReactNode;
  /** True below the `sm` breakpoint. */
  useFullScreenOnMobile: () => boolean;
  /** A style object, so it can sit in an `sx` array: `sx={[mobileFullScreenDialogPaperSx, { p: 0 }]}`. */
  mobileFullScreenDialogPaperSx: SxStyleObject;

  useMap: () => MapContextValue;
  /** The prefixed ids for this integration's sources, layers and images. */
  useMapIds: () => MapIds;
  /**
   * Draws the group and redraws it after every style change; `null` draws
   * nothing. Every source key, layer id and image key must start with
   * `useMapIds().prefix`; a group that breaks this draws nothing and is reported.
   * When the component unmounts, the group's layers and sources go with it,
   * and each image goes once no mounted group of the integration names it, so
   * an updated bundle's image loaders run again for the same ids. A loader's
   * `addImage` does nothing once its group is gone or when the id is already
   * on the map.
   */
  useMapLayerGroup: (group: MapLayerGroup | null) => void;
  /** The empty GeoJSON payload, with one identity. Never mutate it. */
  EMPTY_FEATURE_COLLECTION: FeatureCollection;
  MAP_LAYER_SLOTS: readonly MapLayerSlot[];
  useGeoJsonSourceDataBridge: (
    params: Pick<MapContextValue, "mapRef" | "mapReady" | "styleVersion"> & { visible: boolean },
  ) => GeoJsonSourceDataBridgeHandle;
  useStyleSyncedLayer: (params: {
    map: MapContextValue;
    visible: boolean;
    sourceId: string;
    layerId: string;
    addSource: (map: maplibregl.Map) => void;
    addLayer: (map: maplibregl.Map) => void;
    deps: DependencyList;
  }) => void;
  /** Removes an imperative overlay's layers and sources when the component unmounts. */
  useSlottedLayersCleanup: (
    mapRef: MapContextValue["mapRef"],
    collect: () => SlottedLayersToRemove,
  ) => void;
  /** Runs `apply` whenever the style is ready, including after a style swap; `apply` must be idempotent. */
  subscribeStyleLoaded: (map: maplibregl.Map, apply: () => void) => () => void;
  addLayerInSlot: (
    map: maplibregl.Map,
    spec: maplibregl.AddLayerObject,
    slot: MapLayerSlot,
    order?: number,
  ) => void;
  moveLayerToSlot: (map: StackMap, layerId: string, slot: MapLayerSlot, order: number) => void;
  removeSlottedLayers: (
    map: Pick<
      maplibregl.Map,
      "getLayer" | "removeLayer" | "getSource" | "removeSource" | "getLayersOrder"
    >,
    layerIds: readonly string[],
    sourceIds?: readonly string[],
  ) => void;
  setLayerVisibility: (map: maplibregl.Map, layerId: string, visible: boolean) => void;
  findVectorLineReference: (
    map: maplibregl.Map,
    sourceHints: readonly RegExp[],
  ) => VectorLineReference | null;
  createHeatmapPaint: (
    weightProperty: string,
    weightMax: number,
  ) => NonNullable<maplibregl.HeatmapLayerSpecification["paint"]>;
  useMapView: () => MapView;
  useUserLocation: () => LngLat | null;

  useMapOverlayInteraction: (options: MapOverlayInteractionOptions) => void;
  useMapOverlayPopup: (open?: boolean) => {
    show: (popup: maplibregl.Popup) => void;
    close: () => void;
  };
  registerMapOverlayInteraction: (
    map: maplibregl.Map,
    registration: MapOverlayInteractionRegistration,
  ) => () => void;
  replaceMapOverlayPopup: (map: maplibregl.Map, popup: maplibregl.Popup) => void;
  removeMapOverlayPopup: (map: maplibregl.Map, popup: maplibregl.Popup) => void;
  /**
   * Takes the map's clicks while `isActive()` is true and hands each point to
   * `onPick`; the click's owner is `mode:<id>`. The id must start with
   * `ext:<integration id>:`, which is `useMapIds().prefix`. Register inside an
   * effect of a slot component (`useEffect` or `useLayoutEffect`) and return
   * the result, which removes the mode. It throws while no slot of the integration the id names is mounted (at
   * module scope, or from a callback that settles after the last slot went).
   * Registering an id again replaces its mode and keeps its place in the
   * order. When any slot of the integration crashes, or its last slot
   * unmounts, the host removes all of the integration's modes; a slot that
   * stays mounted does not get its mode back until it registers again. A
   * parking spot being picked and the host's own tools still take the click
   * first. Among active modes, those of integrations listed earlier in the
   * instance's registry win, then those registered earlier.
   */
  registerMapClickMode: (
    id: string,
    mode: { isActive: () => boolean; onPick: (lngLat: [number, number]) => void },
  ) => () => void;
  /** Who owns this physical click, frozen at the first question; `null` when the map does. */
  getMapClickOwner: (event: object) => string | null;
  registerCustomMapHitTester: (
    map: object,
    id: string,
    hit: (point: CanvasPoint) => boolean,
  ) => () => void;
  /** Marks layers that handle their own clicks, so a click on them keeps the selected place. */
  registerInteractiveLayers: (ids: readonly string[]) => () => void;
  buildPopupCard: (
    spec: PopupCardSpec,
    properties: Record<string, unknown>,
    resolveLabel?: (key: string) => string,
  ) => string;
  /**
   * A popup as HTML for `Popup.setHTML`, in the look of the host's own popups.
   * Escapes every text; pass credits as the result of `buildPopupCreditsHtml`.
   */
  buildPopup: (content: PopupContent, creditsHtml?: string) => string;
  /** The same popup as a component, for a popup that renders React. */
  PopupCard: (props: PopupCardProps) => ReactNode;
  buildPopupCreditsHtml: (
    attributions: readonly Attribution[],
    options?: PopupCreditsOptions,
  ) => string;
  usePopupCreditOptions: () => PopupCreditsOptions;
  escapeHtml: (str: string) => string;
  sanitizeUrl: (url: string) => string;

  /**
   * Creates the overlay's store, usually at module scope. When an update
   * loads the new code and it creates the store again under the same
   * `overlayId`, the new store keeps whether the overlay was open and its
   * layer visible; its other state starts from the new code's values.
   */
  createOverlayStore: <
    TExtra extends Record<string, unknown>,
    TActions extends Record<string, (...args: never[]) => void> = Record<never, never>,
  >(
    config: OverlayStoreConfig<TExtra, TActions>,
  ) => OverlayStore<OverlayStoreBase & TExtra & TActions>;
  /** Closes the overlays that exclude this one while its layer is visible. */
  useOverlayExclusion: (overlayId: string, layerVisible: boolean) => void;
  useOverlayVisibilitySetter: (overlayId: string) => (visible: boolean) => void;
  /**
   * Shows or hides the overlay's layer and leaves its panel as it is. An installed
   * integration passes only the id of the overlay it declares; a host may ignore
   * other ids.
   */
  setOverlayLayerVisible: (
    overlayId: string,
    visible: boolean,
    origin: OverlayChangeOrigin,
  ) => void;
  /**
   * Opens the overlay's panel, closing the overlays it excludes, or closes it. An
   * installed integration passes only the id of the overlay it declares; a host may
   * ignore other ids.
   */
  runOverlayTransaction: (
    overlayId: string,
    desired: { panelOpen: boolean; layerVisible?: boolean },
    origin: OverlayChangeOrigin,
  ) => void;
  useOverlayLayerVisible: (overlayId: string) => boolean;
  useOverlayPanelOpen: (overlayId: string) => boolean;
  useOverlaySetLayerVisible: (overlayId: string) => (visible: boolean) => void;
  /** The overlay's manifest `minZoom`; 0 when it is not zoom-gated. */
  useOverlayMinZoom: (overlayId: string) => number;
  OverlayLegend: (props: OverlayLegendProps) => ReactNode;
  LegendSection: (props: LegendSectionProps) => ReactNode;
  LegendSwitch: (props: LegendSwitchProps) => ReactNode;
  LegendChoice: <T extends string | number>(props: LegendChoiceProps<T>) => ReactNode;
  LegendFilters: <T extends string | number>(props: LegendFiltersProps<T>) => ReactNode;
  LegendScale: (props: LegendScaleProps) => ReactNode;
  LegendKey: (props: LegendKeyProps) => ReactNode;
  LegendStatus: (props: LegendStatusProps) => ReactNode;

  useRenderedMapAttributions: (
    layerKey: string,
    layerIds: readonly string[],
    visible: boolean,
    options?: RenderedMapAttributionOptions,
  ) => void;
  useRasterMapAttributions: (
    key: string,
    descriptors: readonly RasterAttributionDescriptor[],
    visible: boolean,
  ) => void;
  addAttributedRasterSource: (
    map: Pick<maplibregl.Map, "getSource" | "addSource">,
    sourceId: string,
    specification: maplibregl.RasterSourceSpecification | maplibregl.RasterDEMSourceSpecification,
    contributors: readonly Attribution[],
    receiptMode?: "uniform" | "response",
  ) => void;
  useMarkerMapAttributions: (
    key: string,
    element: Element | null,
    contributors: readonly Attribution[],
    channel?: "geometry" | "text",
  ) => void;
  useMapAttributions: (layerKey: string, attributions: Attribution[]) => void;
  useContributorResolver: () => (evidence: ContributorEvidence) => Attribution[];
  dataSourceToAttribution: typeof dataSourceToAttribution;
  withFeatureContributors: typeof withFeatureContributors;
  snapshotContributors: typeof snapshotContributors;
  readCapturedContributors: typeof readCapturedContributors;
  parseContributors: typeof parseContributors;
  serializeContributors: typeof serializeContributors;
  contributorKey: typeof contributorKey;

  /**
   * The controls of this integration's panel. Panels do not open while the
   * user navigates: `open()` then does nothing (the console says so once per
   * integration and session) and `isOpen` stays false, and a panel open when
   * navigation starts is closed and stays closed after arrival. A map control
   * shown during navigation opens a portalled dialog instead, or hides itself.
   */
  usePanel: () => PanelControls;
  /** The panel's title row with a button that closes it. The shell draws no title itself. */
  PanelHeader: (props: { title: string; subtitle?: string }) => ReactNode;

  /** True while navigation is anything but idle. */
  useNavigationActive: () => boolean;
  /** `null` while not navigating or before the first fix. */
  useNavigationProgress: () => NavigationProgress | null;
  /** Incidents ahead on the active route; empty outside navigation. */
  useNavIncidents: () => { incidents: IncidentAlert[] };
  selectActiveAlert: (
    alerts: RoadAlert[],
    alongMeters: number,
    speedMps: number,
    spoken: string[],
  ) => ActiveAlert | null;
  useSelectedPlace: () => SelectedPlace | null;
  /** Great-circle distance in metres. */
  haversineDistance: (a: LngLat, b: LngLat) => number;
  /** Initial great-circle bearing a→b, degrees clockwise from north. */
  bearingBetween: (a: LngLat, b: LngLat) => number;
  useDebouncedCallback: <T extends (...args: never[]) => void>(callback: T, delay: number) => T;

  useDeviceCapabilities: () => DeviceCapabilities;
  /** One location fix, from the browser or from the installed app, never from both. */
  useCurrentLocation: () => (options?: {
    highAccuracy?: boolean;
  }) => Promise<ForegroundLocationResult>;
  /** Native voice input inside the installed app once it answered the probe; `null` everywhere else. */
  useVoiceInput: () => VoiceInput | null;
  /** Holds the screen awake in a browser while `active`; does nothing inside the installed app. */
  useWakeLock: (active: boolean) => void;
}
