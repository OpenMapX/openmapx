// A hand-written stand-in for an installed integration's browser bundle. It
// imports nothing: every host package comes from the registry the page fills
// before it imports the bundle, so hooks, theme, query client and map are the
// host's own instances.
const shared = globalThis.__openmapxShared;
const { useEffect, useState } = shared.react;
const { jsx } = shared["react/jsx-runtime"];
const { createPortal } = shared["react-dom"];
const Box = shared["@mui/material/Box"].default;
const { useTheme } = shared["@mui/material/styles"];
const { useQueryClient } = shared["@tanstack/react-query"];
const { useMap } = shared["@openmapx/web-sdk"];
const { Map: MapLibreMap } = shared["maplibre-gl"];

const LAYER_ID = "ext:proof:dot";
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

function ProofLayer() {
  const theme = useTheme();
  const query = useQueryCheck();
  const { mapRef, mapReady, styleVersion } = useMap();
  const [hooks, setHooks] = useState("-");
  const [layer, setLayer] = useState("-");
  const [, setViolationCount] = useState(0);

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

  // styleVersion re-adds the layer after a style swap.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return undefined;
    let cancelled = false;
    const add = () => {
      if (cancelled) return;
      try {
        if (!map.getSource(LAYER_ID)) {
          map.addSource(LAYER_ID, {
            type: "geojson",
            data: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  properties: {},
                  geometry: { type: "Point", coordinates: map.getCenter().toArray() },
                },
              ],
            },
          });
        }
        if (!map.getLayer(LAYER_ID)) {
          map.addLayer({
            id: LAYER_ID,
            type: "circle",
            source: LAYER_ID,
            paint: { "circle-radius": 10, "circle-color": "#d81b60" },
          });
        }
        setLayer(map.getLayer(LAYER_ID) !== undefined ? "ok" : "-");
      } catch {
        map.once("idle", add);
      }
    };
    add();
    return () => {
      cancelled = true;
      map.off("idle", add);
      if (map.getLayer(LAYER_ID)) map.removeLayer(LAYER_ID);
      if (map.getSource(LAYER_ID)) map.removeSource(LAYER_ID);
    };
  }, [mapReady, mapRef, styleVersion]);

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

export default { mapLayer: ProofLayer };
