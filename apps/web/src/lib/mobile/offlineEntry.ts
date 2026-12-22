import { measurementDistanceParts, upcomingManeuverIndex } from "@openmapx/core/navigation";
import * as libre from "maplibre-gl";
import dark from "../../../public/styles/openmapx-dark.json";
import light from "../../../public/styles/openmapx-streets.json";
import { fitPackageBbox } from "../../app/settings/offline/fitPackageBbox";
import { routeGeometryFeatures } from "../../components/map/layers/routeGeometryFeatures";
import type { offlineMapCredits } from "../map";
import { NativeOfflinePackageStorage } from "../offlineAreas/nativeArchiveStorage";
import { registerOfflinePmtilesProtocol } from "../offlineAreas/packageProtocol";
import { createOfflinePackageResolver } from "../offlineAreas/packageResolver";
import { resolveOfflinePackageStyle } from "../offlineAreas/packageStyle";
import { buildScriptFontFaces } from "../scriptFontFaces";
import { BridgeClient } from "./bridgeClient";
import { resolveShellArchiveBridge } from "./nativeArchiveBridge";
import {
  applyNativeSnapshot,
  envelopeOf,
  type NativeReadModel,
  projectionOf,
} from "./nativeSnapshotReducer";
import {
  fittingOfflinePackages,
  offlineCredits,
  renderOfflineCredits,
  supportsPackageCredits,
} from "./offlineCredits";

declare const OFFLINE_WORKER: string;
declare const OFFLINE_SPRITES: Record<string, string>;
declare const OFFLINE_LATIN: string;
declare const OFFLINE_LOGOS: Record<string, string>;
declare const OFFLINE_COPY: Record<
  "de" | "en",
  Pick<
    typeof import("@openmapx/i18n").en,
    "navigation" | "settings" | "mobileShell" | "common" | "footer"
  >
>;

const locale = navigator.language.startsWith("de") ? "de" : "en";
const { navigation, settings, mobileShell, common, footer: messages } = OFFLINE_COPY[locale];
const labels = {
  modified: common.dataModified,
  credits: messages.attributions,
  close: common.close,
  terms: messages.terms,
  termsOfUse: messages.termsOfUse,
  varies: messages.licenceVariesByItem,
  source: messages.sourceLink,
  additionalSource: messages.additionalSource,
  retrieved: messages.retrieved,
};
document.documentElement.lang = locale;
const status = document.querySelector('[role="status"]') as HTMLElement;
const banner = document.querySelector("strong") as HTMLElement;
const recenter = document.querySelector("button") as HTMLButtonElement;
const areas = document.querySelector("select") as HTMLSelectElement;
const footer = document.querySelector("footer") as HTMLElement;
const client = new BridgeClient({ webBuildId: "bundled-offline" });
let map: libre.Map | undefined;
let marker: libre.Marker | undefined;
let current: NativeReadModel | null = null;
let following = true;
let drawnRoute: string | undefined;
let activePackages: Parameters<typeof offlineMapCredits>[0] = [];
const coverage = document.createElement("div");
banner.after(coverage);

function drawRoute(credited: boolean) {
  const route =
    credited && current?.kind === "ground" ? projectionOf(current, "full").route : undefined;
  const source = map?.getSource<libre.GeoJSONSource>("guidance");
  const fingerprint = route ? current?.fingerprint : undefined;
  if (!source || drawnRoute === fingerprint) return;
  drawnRoute = fingerprint;
  source.setData({
    type: "FeatureCollection",
    features: route?.geometry?.length ? routeGeometryFeatures(route, {}) : [],
  });
}

function showGuidance() {
  const view = current && projectionOf(current, "full");
  const credits = offlineCredits(activePackages, view, Boolean(map?.getSource("guidance")), labels);
  const credited = renderOfflineCredits(footer, credits, labels, OFFLINE_LOGOS);
  drawRoute(credited);
  if (!credited) {
    renderOfflineCredits(
      footer,
      offlineCredits(activePackages, null, false, labels),
      labels,
      OFFLINE_LOGOS,
    );
    banner.hidden = false;
    banner.textContent = mobileShell.areaUnavailable;
    marker?.remove();
    marker = undefined;
    recenter.hidden = true;
    return;
  }
  const point = view?.progress?.snapped ?? view?.transitProgress?.position;
  banner.hidden = !view;
  recenter.hidden = !point || !map;
  recenter.ariaLabel = navigation.recenter;
  if (!point) {
    marker?.remove();
    marker = undefined;
  }
  if (!view || !current) return;
  let cue = navigation.waitingForGps;
  if (view.status === "arrived") cue = navigation.arrived;
  else if (view.weakGps) cue = navigation.weakGps;
  else if (view.offRoute) cue = navigation.offlineRerouteUnavailable;
  else if (view.progress && view.route?.steps) {
    const { currentStepIndex, distanceToNextManeuver } = view.progress;
    const step = view.route.steps[upcomingManeuverIndex(currentStepIndex, view.route.steps.length)];
    const { value, unit, decimals } = measurementDistanceParts(
      distanceToNextManeuver,
      current.snapshot.units === "imperial" ? "imperial" : "metric",
    );
    if (step)
      cue = `${value.toLocaleString(locale, { maximumFractionDigits: decimals })} ${unit} · ${step.instruction}`;
  } else if (view.transitProgress?.position) {
    const leg = view.itinerary?.legs[view.transitProgress.currentLegIndex];
    if (leg) cue = [leg.route?.shortName, leg.from.name, leg.to.name].filter(Boolean).join(" → ");
  }
  banner.textContent = cue;
  if (!point || !map) return;
  if (!marker) marker = new libre.Marker().setLngLat(point).addTo(map);
  marker.setLngLat(point);
  if (following) map.jumpTo({ center: point, zoom: Math.max(map.getZoom(), 15) });
}

function requestSnapshot() {
  void client.request("snapshot.request", {}).catch(() => {});
}

function unavailable() {
  status.textContent = mobileShell.areaUnavailable;
}

async function start() {
  if (!client.attach()) return;
  client.subscribe((message) => {
    if (message.type === "session.stopped" && message.payload.sessionId === current?.sessionId) {
      current = null;
      showGuidance();
    }
    if (message.type !== "snapshot.update") return;
    const incoming = envelopeOf(message.payload.snapshot);
    if (!incoming) {
      // An empty reply after suspension means native has already ended the trip.
      current = null;
      showGuidance();
      return;
    }
    const result = applyNativeSnapshot(current, incoming);
    if (!result.ok) {
      if (result.reason === "need-full-snapshot") requestSnapshot();
      return;
    }
    current = result.model;
    showGuidance();
  });
  const hello = await client.hello();
  if (hello.selectedProtocolVersion === null) {
    status.textContent = mobileShell.updateRequired;
    return;
  }
  if (hello.activeSession) requestSnapshot();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) requestSnapshot();
  });
  if (!hello.capabilities.nativeArchiveStore) return unavailable();
  resolveShellArchiveBridge(client);
  status.textContent = settings.offlineVerifying;
  let corrupt = false;
  let unsupported = false;
  const storage = new NativeOfflinePackageStorage({
    readOnly: true,
    onCorrupt: (id, reason) => {
      if (reason) unsupported = true;
      corrupt = true;
      unavailable();
      // During the initial listing the resolver already skips damaged records.
      if (!map) return;
      const selected = areas.value === id;
      resolver.exclude(id);
      areas.options.namedItem(id)?.remove();
      areas.hidden = !areas.length;
      map.setStyle(mapStyle(), { diff: false });
      if (selected && areas.length && !(following && marker)) frame(areas.value);
      updateCoverage();
    },
  });
  const resolver = createOfflinePackageResolver(storage, { tileSchema: "openmaptiles" });
  await resolver.refresh();
  const candidates = resolver.compatiblePackageIds().flatMap((packageId) => {
    const record = resolver.get(packageId);
    if (!record) return [];
    if (!supportsPackageCredits(record.manifest.attribution)) {
      resolver.exclude(packageId);
      corrupt = true;
      unavailable();
      return [];
    }
    return [record];
  });
  if (!candidates.length) {
    if (unsupported) status.textContent = settings.offlineNativeRecovery;
    else if (!corrupt) status.textContent = settings.noAreas;
    return;
  }
  await document.fonts.ready;
  // Measure the exact wrapped footer at its real width, including the safe
  // area, action and current cue. Leave at least two thirds for the map and controls.
  function selectPackages() {
    const view = current && projectionOf(current, "full");
    const trial = document.createElement("footer");
    trial.className = "measure";
    trial.ariaHidden = "true";
    document.body.append(trial);
    try {
      return fittingOfflinePackages(
        candidates.filter((p) => resolver.get(p.id)),
        (candidate) => {
          const credits = offlineCredits(candidate, view, true, labels);
          if (!renderOfflineCredits(trial, credits, labels, OFFLINE_LOGOS)) return false;
          return (
            trial.offsetHeight <= Math.floor(document.body.clientHeight / 3) &&
            trial.scrollWidth <= trial.clientWidth
          );
        },
      );
    } finally {
      trial.remove();
    }
  }
  let packages = selectPackages();
  function showAreas() {
    const selected = areas.value;
    areas.replaceChildren();
    for (const area of packages) {
      const option = new Option(area.name, area.id);
      option.id = area.id;
      areas.add(option);
    }
    if (packages.some((p) => p.id === selected)) areas.value = selected;
    areas.hidden = !packages.length;
    if (unsupported) status.textContent = settings.offlineNativeRecovery;
    else if (corrupt) unavailable();
    else if (packages.length < candidates.length)
      status.textContent = mobileShell.areaCreditUnavailable;
    else status.textContent = "";
  }
  showAreas();
  libre.setWorkerUrl(URL.createObjectURL(new Blob([OFFLINE_WORKER], { type: "text/javascript" })));
  registerOfflinePmtilesProtocol(libre, resolver);
  function mapStyle(): libre.StyleSpecification {
    const usable = packages.filter((area) => resolver.get(area.id));
    if (!usable.length) return { version: 8, sources: {}, layers: [] };
    const style = resolveOfflinePackageStyle(
      {
        ...(matchMedia("(prefers-color-scheme: dark)").matches ? dark : light),
        sprite: "bundled://styles/sprite",
        "font-faces": buildScriptFontFaces("https://offline.invalid"),
      },
      usable.map(({ id, manifest }) => ({ packageId: id, manifest })),
    ) as libre.StyleSpecification;
    for (const faces of Object.values(style["font-faces"] ?? {})) {
      if (Array.isArray(faces))
        faces.push({ url: OFFLINE_LATIN, "unicode-range": ["U+0000-00FF"] });
    }
    return style;
  }
  map = new libre.Map({
    container: document.querySelector("main") as HTMLElement,
    style: mapStyle(),
    attributionControl: false,
    transformRequest: (url) => ({ url: OFFLINE_SPRITES[url] ?? url }),
  });
  map.on("style.load", () => {
    if (!map) return;
    map.addSource("guidance", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    map.addLayer({
      id: "guidance",
      type: "line",
      source: "guidance",
      paint: { "line-color": "#3176de", "line-width": 5 },
    });
    drawnRoute = undefined;
    activePackages = packages.filter((p) => resolver.get(p.id));
    showGuidance();
    map.getContainer().style.visibility = "";
  });
  function updateCoverage() {
    if (!map) return;
    coverage.textContent = resolver.packageForCoordinate(
      map.getCenter().toArray(),
      packages.map((area) => area.id),
    )
      ? ""
      : navigation.offlineMapNotDownloaded;
  }
  map.on("moveend", updateCoverage);
  activePackages = packages;
  new ResizeObserver(() => map?.resize()).observe(map.getContainer());
  areas.ariaLabel = settings.overviewTitle;
  function refit() {
    if (!map) return;
    const next = selectPackages();
    if (next.length === packages.length && next.every((p, i) => p === packages[i])) return;
    const previous = areas.value;
    packages = next;
    showAreas();
    // Never paint a newly selected style under the previous credits.
    map.getContainer().style.visibility = "hidden";
    map.setStyle(mapStyle(), { diff: false });
    if (areas.value && areas.value !== previous && !(following && marker)) frame(areas.value);
    updateCoverage();
  }
  window.addEventListener("resize", refit);
  new ResizeObserver(() => {
    if (
      footer.offsetHeight > Math.floor(document.body.clientHeight / 3) ||
      packages.length < candidates.length
    )
      refit();
  }).observe(footer);
  function frame(id: string) {
    const area = resolver.get(id);
    if (!area || !map) return;
    fitPackageBbox(map, area.manifest.coverage.bbox, { padding: 20, duration: 0 });
    if (map.getZoom() < area.manifest.coverage.minZoom) map.setZoom(area.manifest.coverage.minZoom);
  }
  frame(areas.value);
  areas.onchange = () => {
    following = false;
    frame(areas.value);
  };
  map.on("dragstart", () => {
    following = false;
  });
  recenter.onclick = () => {
    following = true;
    showGuidance();
  };
  showGuidance();
}

window.addEventListener("load", () => void start().catch(unavailable), { once: true });
