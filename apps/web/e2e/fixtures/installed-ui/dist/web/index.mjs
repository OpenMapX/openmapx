// A hand-written stand-in for an installed integration's browser bundle. It
// imports nothing: every host package comes from the registry the page fills
// before it imports the bundle, so hooks, theme, query client and map are the
// host's own instances.
const shared = globalThis.__openmapxShared;
const { useEffect, useMemo, useState } = shared.react;
const { jsx } = shared["react/jsx-runtime"];
const { createPortal } = shared["react-dom"];
const Box = shared["@mui/material/Box"].default;
const SvgIcon = shared["@mui/material/SvgIcon"].default;
const { useTheme } = shared["@mui/material/styles"];
const { useQueryClient } = shared["@tanstack/react-query"];
const {
  AttributionStrip,
  MapControlButton,
  PanelHeader,
  useMap,
  useMapIds,
  useMapLayerGroup,
  usePanel,
  useTranslations,
} = shared["@openmapx/web-sdk"];
const { Map: MapLibreMap } = shared["maplibre-gl"];

const ASSET_PATH = new URL("../../assets/dot.svg", import.meta.url).pathname;

const violations = {};
const violationListeners = new Set();
document.addEventListener("securitypolicyviolation", (event) => {
  const directive = event.violatedDirective || event.effectiveDirective || "unknown";
  violations[directive] = (violations[directive] ?? 0) + 1;
  for (const listener of violationListeners) listener();
});

function scriptViolations() {
  return Object.entries(violations)
    .filter(([directive]) => directive.startsWith("script-src"))
    .reduce((sum, [, count]) => sum + count, 0);
}

function otherViolations() {
  return Object.keys(violations).filter((directive) => !directive.startsWith("script-src"));
}

function useQueryCheck() {
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: called on every render; the catch only turns a missing client into a failed check instead of a crash
    useQueryClient();
    return "ok";
  } catch {
    return "-";
  }
}

/** The dot at the map's centre when the map became ready, drawn as a layer group. */
function useProofDot(layerId) {
  const { mapRef, mapReady } = useMap();
  const ids = useMapIds();
  const [center, setCenter] = useState(null);

  useEffect(() => {
    const map = mapRef.current;
    if (mapReady && map && center === null) setCenter(map.getCenter().toArray());
  }, [mapReady, mapRef, center]);

  const group = useMemo(() => {
    if (center === null) return null;
    const source = ids.source("dot");
    return {
      sources: {
        [source]: {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: [
              { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: center } },
            ],
          },
        },
      },
      layers: [
        {
          id: layerId,
          type: "circle",
          source,
          slot: "overlay-points",
          paint: { "circle-radius": 10, "circle-color": "#d81b60" },
        },
      ],
    };
  }, [center, ids, layerId]);

  useMapLayerGroup(group);
}

/** "ok" once the layer is on the map; the host adds it, also after a style swap. */
function useLayerPresence(layerId) {
  const { mapRef, mapReady } = useMap();
  const [present, setPresent] = useState("-");

  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return undefined;
    const check = () => setPresent(map.getLayer(layerId) !== undefined ? "ok" : "-");
    check();
    map.on("styledata", check);
    map.on("idle", check);
    return () => {
      map.off("styledata", check);
      map.off("idle", check);
    };
  }, [mapReady, mapRef, layerId]);

  return present;
}

function ProofLayer() {
  const theme = useTheme();
  const query = useQueryCheck();
  const { mapRef } = useMap();
  const layerId = useMapIds().layer("dot");
  const [hooks, setHooks] = useState("-");
  const [, setViolationCount] = useState(0);

  useProofDot(layerId);
  const layer = useLayerPresence(layerId);

  useEffect(() => {
    setHooks("ok");
  }, []);

  useEffect(() => {
    const listener = () => setViolationCount((count) => count + 1);
    violationListeners.add(listener);
    return () => {
      violationListeners.delete(listener);
    };
  }, []);

  const themeValue = String(theme.palette.primary.main);
  const mapCheck = mapRef.current instanceof MapLibreMap ? "ok" : "-";
  const cspScript = scriptViolations();
  const other = otherViolations();
  const lines = [
    `hooks ${hooks}`,
    `theme ${themeValue}`,
    `query ${query}`,
    `map ${mapCheck}`,
    `layer ${layer}`,
    `asset ${ASSET_PATH}`,
    `csp script-src ${cspScript}`,
  ];
  if (other.length > 0) lines.push(`csp other ${other.join(" ")}`);

  return createPortal(
    jsx(Box, {
      "data-testid": "installed-ui-proof",
      "data-hooks": hooks,
      "data-theme": themeValue,
      "data-query": query,
      "data-map": mapCheck,
      "data-layer": layer,
      "data-asset": ASSET_PATH,
      "data-csp-script": String(cspScript),
      "data-csp-other": other.join(" "),
      sx: {
        position: "fixed",
        top: 8,
        left: 8,
        zIndex: 100000,
        padding: "6px 8px",
        backgroundColor: "#fff",
        color: "#000",
        fontSize: "12px",
        lineHeight: 1.4,
        fontFamily: "monospace",
        border: "1px solid #000",
        pointerEvents: "none",
      },
      children: lines.map((line) => jsx("div", { children: line }, line)),
    }),
    document.body,
  );
}

function ProofLegend() {
  const t = useTranslations();
  return jsx(Box, {
    sx: { display: "flex", alignItems: "center", gap: 1, fontSize: 12 },
    children: [
      jsx(
        Box,
        { sx: { width: 10, height: 10, borderRadius: "50%", backgroundColor: "#d81b60" } },
        "dot",
      ),
      jsx("span", { children: t("title") }, "label"),
    ],
  });
}

function ProofControl() {
  const t = useTranslations();
  const { open } = usePanel();
  return jsx(MapControlButton, {
    label: t("control"),
    onClick: () => open({ from: "control" }),
    children: jsx(SvgIcon, {
      sx: { fontSize: 18, color: "primary.main" },
      children: jsx("circle", { cx: 12, cy: 12, r: 6 }),
    }),
  });
}

// The OpenConditions v0.12.0 camera policy with a local synthetic frame.
// Never include live camera images in test or review artifacts.
function CameraFrame() {
  const copyright =
    'Webcams provided by <a href="https://www.windy.com/">windy.com</a> — <a href="https://www.windy.com/webcams/add">add new webcam</a>';
  const terms = "https://account.windy.com/agreements/windy-webcams-api-terms-of-use";
  const provider = {
    sourceId: "camera-proof",
    name: "Windy",
    url: "https://www.windy.com/webcams",
    attributionText: copyright,
    licensing: {
      version: 1,
      bindings: [
        {
          scope: "service",
          subject: "Webcams API",
          license: { kind: "unknown" },
          attribution: {
            placement: "visible",
            surfaces: ["map", "image", "content"],
            basis: "provider-terms",
            reviewedAt: "2026-10-14",
            evidenceUrls: [terms, "https://api.windy.com/webcams/terms"],
            reason:
              "Normal site text size/color; Every image links own API-supplied webcam page or player; No arbitrary redistribution",
            compactText: copyright,
            prominence: "normal",
          },
        },
      ],
    },
  };
  return jsx(Box, {
    component: "figure",
    sx: { mx: 2 },
    children: [
      jsx(
        "a",
        {
          href: "https://www.windy.com/webcams/1179853135",
          children: jsx("img", {
            src:
              "data:image/svg+xml," +
              encodeURIComponent(
                '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20" fill="#d81b60"/></svg>',
              ),
            width: 48,
            height: 48,
            alt: "Synthetic camera frame",
          }),
        },
        "frame",
      ),
      jsx(
        AttributionStrip,
        { attributions: [provider], surface: "image", provenanceDisplay: "details" },
        "credit",
      ),
    ],
  });
}

function ProofPanel({ params }) {
  const t = useTranslations("panel");
  return jsx(Box, {
    "data-testid": "installed-ui-panel",
    children: [
      jsx(PanelHeader, { title: t("heading") }, "header"),
      jsx(
        Box,
        {
          sx: { px: 2, py: 1, fontSize: 14 },
          children: `opened from ${params?.from ?? "-"}`,
        },
        "body",
      ),
      jsx(CameraFrame, {}, "camera"),
    ],
  });
}

export default {
  mapLayer: ProofLayer,
  legend: ProofLegend,
  mapControl: ProofControl,
  panel: ProofPanel,
};
