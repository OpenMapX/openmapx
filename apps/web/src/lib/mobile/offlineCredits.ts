import type { TripSnapshot } from "@openmapx/core";
import {
  type AttributionDetailLabels,
  buildAttributionPresentation,
  projectAttributionPresentations,
  serializeAttributionDetail,
  staticAttributionText,
} from "@openmapx/core/attribution";
import { prepareManeuverPositions, upcomingManeuverIndex } from "@openmapx/core/navigation";
import {
  contributorKey,
  contributorsForNestedRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { captureGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import { ATTRIBUTION_LOGO_ASSETS } from "../attributionLogoAssets";
import { OPENMAPTILES_ATTRIBUTION, OSM_ATTRIBUTION, offlineMapCredits } from "../map";

type Labels = AttributionDetailLabels & { credits: string; close: string };
/** What the screen shows of a trip, whose sources it has to credit. */
export type OfflineTrip = Pick<
  TripSnapshot,
  | "status"
  | "weakGps"
  | "coasting"
  | "offRoute"
  | "route"
  | "progress"
  | "itinerary"
  | "transitProgress"
>;

/** Refuse an unbounded or empty list before it can replace a usable package. */
export function supportsPackageCredits(values: readonly string[]) {
  return (
    values.length > 0 &&
    values.length <= 64 &&
    values.every(
      (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 2048,
    )
  );
}

/** Retain previously installed areas first. A large new notice cannot displace
 * a usable combination, and exclusions never delete downloaded packages. */
export function fittingOfflinePackages<T extends { createdAt: number }>(
  packages: readonly T[],
  fits: (candidate: readonly T[]) => boolean,
): T[] {
  const ordered = [...packages].sort((a, b) => a.createdAt - b.createdAt);
  const accepted: T[] = [];
  for (const area of ordered) if (fits([...accepted, area])) accepted.push(area);
  return accepted;
}

function cueCredits(view: OfflineTrip | null) {
  if (!view || view.status === "arrived" || view.offRoute) return [];
  // An estimated position keeps its turn on the screen; see `showGuidance`.
  if (view.weakGps && !view.coasting) return [];
  if (view.progress && view.route?.steps) {
    const route = view.route;
    const i = upcomingManeuverIndex(view.progress.currentStepIndex, route.steps.length);
    const step = route.steps[i];
    if (!step) return [];
    const current = view.progress.currentStepIndex;
    const field = (index: number, name: string) => {
      const record = route.steps[index];
      return record
        ? contributorsForNestedRecordFields(route, [{ field: `steps.${index}`, record }], [name])
        : [];
    };
    const instruction = field(i, "instruction");
    if (!Number.isFinite(view.progress.distanceToNextManeuver)) return instruction;
    // computeProgress uses the end of the current step. The *next* step's
    // distance never enters the displayed value.
    if (prepareManeuverPositions(route).metric === "geometry") {
      return snapshotContributors(
        instruction,
        captureGeometryContributors(route).flatMap((span) => span.contributors ?? []),
        field(current, "coordinates"),
        field(i, "coordinates"),
      );
    }
    const distance =
      current >= route.steps.length - 1
        ? contributorsForNestedRecordFields(route, [], ["distance"])
        : route.steps.slice(0, current + 1).flatMap((_, index) => field(index, "distance"));
    return snapshotContributors(instruction, distance);
  }
  if (!view.transitProgress?.position || !view.itinerary) return [];
  const plan = view.itinerary;
  const index = view.transitProgress.currentLegIndex;
  const leg = plan.legs[index];
  if (!leg) return [];
  const path = [
    {
      field: `legs.${index}`,
      record: { ...leg, contributors: leg.contributors ?? leg.attributions },
    },
  ];
  return snapshotContributors(
    ...(["from", "to", "route"] as const).map((field) => {
      const record = leg[field];
      return record
        ? contributorsForNestedRecordFields(
            plan,
            [...path, { record, field }],
            [field === "route" ? "shortName" : "name"],
          )
        : [];
    }),
  );
}

// The bundled page cannot navigate. Use the reviewed non-link wording for
// these exact products only. The dialog retains the original links and terms.
// https://osmfoundation.org/wiki/Licence/Attribution_Guidelines
// https://github.com/openmaptiles/openmaptiles/blob/master/LICENSE.md
const offlineNotices = new Map([
  [contributorKey(OSM_ATTRIBUTION), "© OpenStreetMap (ODbL)"],
  [contributorKey(OPENMAPTILES_ATTRIBUTION), "© OpenMapTiles.org"],
]);

/** The style composites every accepted area. The area selector only moves the camera.
 * A navigation cue can still be displayed on a device with no downloaded map. */
export function offlineCredits(
  packages: Parameters<typeof offlineMapCredits>[0],
  view: OfflineTrip | null,
  drawn: boolean,
  labels: Labels,
) {
  const geometry =
    drawn && view?.route?.geometry
      ? captureGeometryContributors(view.route).flatMap((span) => span.contributors ?? [])
      : [];
  const map = snapshotContributors(
    packages.length ? offlineMapCredits(packages) : [],
    geometry,
  ).map((receipt) => {
    const entry = buildAttributionPresentation(receipt, "map", labels);
    const visibleHtml = offlineNotices.get(contributorKey(receipt));
    return visibleHtml ? { ...entry, visibleHtml } : entry;
  });
  const cue = cueCredits(view).map((receipt) =>
    buildAttributionPresentation(receipt, "content", labels),
  );
  const group = projectAttributionPresentations([...map, ...cue]);
  // Optional integration logos are online-only. Every policy logo must
  // have a reviewed asset and a corresponding file in this binary.
  const required = [...new Set(group.visible.flatMap((notice) => notice.logos))].filter(
    (ref) => !ref.startsWith("source:"),
  );
  const logos = required.flatMap((ref) =>
    Object.hasOwn(ATTRIBUTION_LOGO_ASSETS, ref)
      ? [ATTRIBUTION_LOGO_ASSETS[ref as keyof typeof ATTRIBUTION_LOGO_ASSETS]]
      : [],
  );
  return {
    visible: group.visible.map((notice) => staticAttributionText(notice.html)).filter(Boolean),
    normal: group.visible.some((n) => n.prominence === "normal"),
    logos,
    unresolvedLogo: logos.length !== required.length,
    details: group.details.map((entry) => serializeAttributionDetail(entry, labels, "text")),
  };
}

const previous = new WeakMap<HTMLElement, string>();
/** Static destinations are readable and selectable. The isolated document cannot
 * leave the bundled origin, so the complete disclosure is local too. */
export function renderOfflineCredits(
  footer: HTMLElement,
  projection: ReturnType<typeof offlineCredits>,
  labels: Labels,
  images: Record<string, string>,
) {
  if (projection.unresolvedLogo) return false;
  const logos = [];
  for (const logo of projection.logos) {
    const src = images[logo.src];
    const darkSrc = logo.darkSrc && images[logo.darkSrc];
    if (!src || (logo.darkSrc && !darkSrc)) return false;
    logos.push({ ...logo, src, darkSrc });
  }
  const key = JSON.stringify(projection);
  if (previous.get(footer) === key) return true;
  previous.set(footer, key);
  const old = footer.querySelector("dialog");
  const wasOpen = old?.open;
  const restore = footer.contains(document.activeElement);
  if (wasOpen) old.close();
  footer.replaceChildren();
  footer.hidden = !projection.details.length;
  if (footer.hidden) return true;
  const text = document.createElement("span");
  text.textContent = projection.visible.join(" | ");
  if (projection.normal) text.className = "normal";
  footer.append(text);
  for (const logo of logos) {
    const picture = document.createElement("picture");
    if (logo.darkSrc) {
      const source = document.createElement("source");
      source.media = "(prefers-color-scheme: dark)";
      source.srcset = logo.darkSrc;
      picture.append(source);
    }
    const img = document.createElement("img");
    img.alt = logo.name;
    img.height = 18;
    img.src = logo.src;
    picture.append(img);
    footer.append(picture, ` ${logo.href} `);
  }
  const open = document.createElement("button");
  open.textContent = labels.credits;
  open.setAttribute("aria-haspopup", "dialog");
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-label", labels.credits);
  const close = document.createElement("button");
  close.textContent = labels.close;
  close.onclick = () => dialog.close();
  dialog.append(close);
  for (const receipt of projection.details) {
    const row = document.createElement("p");
    row.textContent = receipt;
    dialog.append(row);
  }
  open.onclick = () => dialog.showModal();
  footer.append(open, dialog);
  if (restore || wasOpen) open.focus({ preventScroll: true });
  if (wasOpen) dialog.showModal();
  return true;
}
