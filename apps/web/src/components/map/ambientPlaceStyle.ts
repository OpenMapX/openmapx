import type {
  ExpressionSpecification,
  LayerSpecification,
  Map as MapLibreMap,
  SymbolLayerSpecification,
} from "maplibre-gl";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";

// Publication categories use OSM/Overture names. Rendering alone adapts these
// to OpenMapTiles classes; canonical identities and published data stay intact.
const classAliases: Record<string, string> = {
  association: "office",
  company: "office",
  government: "office",
  educational_institution: "office",
  lawyer: "office",
  accountant: "office",
  insurance: "office",
  estate_agent: "office",
  architect: "office",
  ngo: "office",
  diplomatic: "office",
  employment_agency: "office",
  newspaper: "office",
  notary: "office",
  tax_advisor: "office",
  attorney_or_law_firm: "office",
  legal_service: "office",
  financial_service: "office",
  real_estate_service: "office",
  corporate_or_business_office: "office",
  professional_service: "office",
  fashion_and_apparel_store: "clothing_store",
  dental_clinic: "dentist",
  diagnostics_imaging_or_lab_service: "doctors",
  behavioral_or_mental_health_clinic: "doctors",
  physical_medicine_and_rehabilitation: "doctors",
  outpatient_care_facility: "doctors",
  private_lodging: "lodging",
  bars: "bar",
  hairdressers: "hairdresser",
  dentists: "dentist",
  veterinarians: "veterinary",
  cinemas: "cinema",
  gyms: "sports_centre",
  laundromats: "laundry",
  bookstores: "library",
  shopping_malls: "shop",
  markets: "grocery",
  nightlife: "bar",
  opticians: "shop",
  doctor: "doctors",
  supermarket: "grocery",
  department_store: "grocery",
  marketplace: "grocery",
  clothes: "clothing_store",
  alcohol: "alcohol_shop",
  townhall: "town_hall",
  community_centre: "town_hall",
  courthouse: "town_hall",
  post_office: "post",
  parcel_locker: "post",
  post_box: "post",
  kindergarten: "school",
  university: "college",
  station: "railway",
  tram_stop: "railway",
  bus_stop: "bus",
  bus_station: "bus",
  aerodrome: "airport",
  charging_station: "fuel",
  gas_station: "fuel",
  car_repair: "car",
  hotel: "lodging",
  hostel: "lodging",
  motel: "lodging",
  guest_house: "lodging",
  gallery: "art_gallery",
  archaeological_site: "monument",
  ruins: "castle",
  fitness_centre: "sports_centre",
  food_court: "fast_food",
  nightclub: "bar",
  books: "library",
};

const shopSubclasses = [
  "convenience",
  "kiosk",
  "beauty",
  "gift",
  "jewelry",
  "furniture",
  "mall",
  "florist",
  "hardware",
  "doityourself",
  "shoes",
  "mobile_phone",
  "pet",
  "ticket",
  "travel_agency",
  "garden_centre",
  "electronics",
  "computer",
  "massage",
  "tattoo",
  "cosmetics",
  "perfumery",
  "tailor",
  "accessories",
  "motorcycle",
  "locksmith",
  "watches",
  "paint",
  "fabric",
  "chemist",
  "optician",
  "hearing_aids",
  "coffee",
  "chocolate",
  "confectionery",
];
const categoryClass = [
  "match",
  ["get", "category"],
  shopSubclasses,
  "shop",
  ...Object.entries(classAliases).flat(),
  ["get", "category"],
] as ExpressionSpecification;

/** Remap only feature lookups, leaving literal labels and sprite names alone. */
function adapt(value: unknown): unknown {
  if (!Array.isArray(value) || value[0] === "literal") return value;
  if (value[0] === "get" && value.length === 2) {
    if (value[1] === "class") return categoryClass;
    if (value[1] === "subclass") return ["get", "category"];
  }
  return value.map(adapt);
}

/** Legacy hosted styles use token strings rather than feature expressions. */
function adaptSpriteTokens(value: string): string | ExpressionSpecification {
  if (!/\{(?:class|subclass)\}/.test(value)) return value;
  return [
    "concat",
    ...value
      .split(/(\{(?:class|subclass)\})/)
      .filter(Boolean)
      .map((part) =>
        part === "{class}" ? categoryClass : part === "{subclass}" ? ["get", "category"] : part,
      ),
  ] as ExpressionSpecification;
}

/** Borrow the active style's assets and cartography, including hosted styles. */
export function ambientPlaceStyle(
  layers: readonly LayerSpecification[],
  landmark: boolean,
  dark: boolean,
): Pick<SymbolLayerSpecification, "layout" | "paint"> {
  const ordinary =
    layers.find((layer) => layer.id === "poi-level-1" && layer.type === "symbol") ??
    layers.find(
      (layer) =>
        layer.type === "symbol" && layer["source-layer"] === "poi" && layer.layout?.["text-field"],
    );
  const template = landmark
    ? (layers.find((layer) => layer.id === "poi-landmark" && layer.type === "symbol") ?? ordinary)
    : ordinary;
  const symbol = template?.type === "symbol" ? template : undefined;
  const layout = symbol?.layout ?? {};
  return {
    layout: {
      // Keep unrelated basemap visibility, filters and sort keys out of this
      // source. Placement and zoom eligibility remain publication-owned.
      "icon-image": (typeof layout["icon-image"] === "string"
        ? adaptSpriteTokens(layout["icon-image"])
        : adapt(layout["icon-image"])) as NonNullable<
        SymbolLayerSpecification["layout"]
      >["icon-image"],
      // A larger landmark badge can collide where a normal native POI fits.
      // Keep the stronger landmark label with the ordinary native badge size.
      "icon-size": adapt(
        ordinary?.type === "symbol" ? (ordinary.layout?.["icon-size"] ?? 1) : 1,
      ) as NonNullable<SymbolLayerSpecification["layout"]>["icon-size"],
      "icon-padding": layout["icon-padding"] ?? 2,
      "text-font": layout["text-font"] ?? ["Noto Sans Regular"],
      "text-size": layout["text-size"] ?? 12,
      "text-max-width": landmark ? 6 : (layout["text-max-width"] ?? 9),
      "text-padding": layout["text-padding"] ?? 2,
      "text-anchor": "top",
      "text-variable-anchor-offset": [
        "literal",
        landmark
          ? [
              "top",
              [0, 1.3],
              "bottom",
              [0, -1.3],
              "left",
              [1.3, 0],
              "right",
              [-1.3, 0],
              "top-left",
              [0.92, 0.92],
              "top-right",
              [-0.92, 0.92],
            ]
          : ["top", [0, 1.05]],
      ],
      "icon-allow-overlap": false,
      "icon-ignore-placement": false,
      "text-allow-overlap": false,
      "text-ignore-placement": false,
      // Keep the badge and label together, as one native POI.
      "icon-optional": false,
      "text-optional": false,
    },
    paint: {
      ...(symbol?.paint
        ? Object.fromEntries(
            Object.entries(symbol.paint).map(([key, value]) => [key, adapt(value)]),
          )
        : {
            "text-color": dark ? "#9aa0a6" : "#5f6368",
            "text-halo-color": dark ? "rgba(11, 15, 20, 0.85)" : "rgba(255,255,255,0.8)",
            "text-halo-width": 1,
            "text-halo-blur": 0.5,
          }),
    },
  };
}

// Keep MapLibre's native viewport perspective and collision placement. A
// pitch band changes text contrast only. Badges remain full click targets.
const SECONDARY_LABELS = new Map([
  ["house-number", 0.48],
  ["poi-street-fixtures", 0.62],
  ["poi-level-3", 0.72],
  ["poi-neighborhood-business", 0.76],
  ["ambient-places-labels", 0.8],
  ["poi-level-2", 0.86],
]);

export function secondaryLabelOpacity(
  id: string,
  opacity: number,
  steep: boolean,
): number | ExpressionSpecification {
  const minimum = SECONDARY_LABELS.get(id);
  if (minimum === undefined) return opacity;
  const faded = opacity * (steep ? minimum : (1 + minimum) / 2);
  if (id === "house-number") return faded;
  return ["case", ["any", ["has", "wheelchair"], ["has", "accessible"]], opacity, faded];
}

/** Apply once per owned symbol layer. Late ambient layers and replacement
 * styles can have new native paint, even if the layer id stays the same. */
export function applySecondaryLabels(map: MapLibreMap, steep: boolean): () => void {
  let seen = new WeakSet<object>();
  const restore = new Map<string, () => void>();
  const reset = () => {
    for (const restoreOpacity of restore.values()) restoreOpacity();
    restore.clear();
    seen = new WeakSet();
  };
  // A diff can keep the layer object but replace its paint. Reset before
  // the style-load callback captures that new baseline.
  map.on("style.load", reset);
  const unsubscribe = subscribeStyleLoaded(map, () => {
    let ownedStyle: boolean | undefined;
    for (const id of SECONDARY_LABELS.keys()) {
      const layer = map.getLayer(id);
      if (layer?.type !== "symbol" || seen.has(layer)) continue;
      seen.add(layer);
      if (id === "ambient-places-labels") {
        if (layer.source !== "ambient-places-source") continue;
      } else {
        if (layer.source !== "openmaptiles") continue;
        ownedStyle ??= ["OpenMapX Streets", "OpenMapX Dark"].includes(map.getStyle().name ?? "");
        if (!ownedStyle) continue;
      }
      const original = map.getPaintProperty(id, "text-opacity");
      if (original !== undefined && typeof original !== "number") continue;
      const applied = secondaryLabelOpacity(id, original ?? 1, steep);
      map.setPaintProperty(id, "text-opacity", applied);
      restore.set(id, () => {
        if (
          map.getLayer(id) === layer &&
          JSON.stringify(map.getPaintProperty(id, "text-opacity")) === JSON.stringify(applied)
        ) {
          map.setPaintProperty(id, "text-opacity", original);
        }
      });
    }
  });
  return () => {
    unsubscribe();
    map.off("style.load", reset);
    reset();
  };
}
