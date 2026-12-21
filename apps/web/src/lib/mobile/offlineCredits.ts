import type { NativeNavigationProjection } from "@openmapx/core";
import {
  type AttributionDetailLabels,
  buildAttributionPresentation,
  projectAttributionPresentations,
  serializeAttributionDetail,
  staticAttributionText,
} from "@openmapx/core/attribution";
import { upcomingManeuverIndex } from "@openmapx/core/navigation";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForNestedRecordFields,
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { captureGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import { ATTRIBUTION_LOGO_ASSETS } from "../attributionLogoAssets";
import { offlineMapCredits } from "../map";

type Labels = AttributionDetailLabels & { credits: string; close: string };
type Projection = NativeNavigationProjection | null;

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

function cueCredits(view: Projection) {
  if (!view || view.status === "arrived" || view.weakGps || view.offRoute) return [];
  if (view.progress && view.route?.steps) {
    const route = view.route;
    const i = upcomingManeuverIndex(view.progress.currentStepIndex, route.steps.length);
    const step = route.steps[i];
    if (!step) return [];
    return contributorsForNestedRecordFields(
      route,
      [{ field: `steps.${i}`, record: step }],
      ["instruction", "distance"],
    );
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
    contributorsForRecordFields(leg, ["route.shortName", "from.name", "to.name"]),
  );
}

/** The style composites every compatible area. The area selector only moves the camera.
 * A navigation cue can still be displayed on a device with no downloaded map. */
export function offlineCredits(
  packages: Parameters<typeof offlineMapCredits>[0],
  view: Projection,
  drawn: boolean,
  labels: Labels,
) {
  const geometry =
    drawn && view?.route?.geometry
      ? captureGeometryContributors(view.route).flatMap((span) => span.contributors)
      : [];
  const present = (receipts: readonly Attribution[], surface: "map" | "content") =>
    receipts.map((receipt) => buildAttributionPresentation(receipt, surface, labels));
  const map = present(
    snapshotContributors(packages.length ? offlineMapCredits(packages) : [], geometry),
    "map",
  );
  const cue = present(cueCredits(view), "content");
  const group = projectAttributionPresentations([...map, ...cue]);
  const logos = [...new Set(group.visible.flatMap((notice) => notice.logos))].flatMap((ref) =>
    typeof ref === "string" && Object.hasOwn(ATTRIBUTION_LOGO_ASSETS, ref)
      ? [ATTRIBUTION_LOGO_ASSETS[ref as keyof typeof ATTRIBUTION_LOGO_ASSETS]]
      : [],
  );
  return {
    visible: group.visible.map((notice) => staticAttributionText(notice.html)).filter(Boolean),
    normal: group.visible.some((n) => n.prominence === "normal"),
    logos,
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
  const key = JSON.stringify(projection);
  if (previous.get(footer) === key) return;
  previous.set(footer, key);
  const old = footer.querySelector("dialog");
  const wasOpen = old?.open;
  const restore = footer.contains(document.activeElement);
  old?.close();
  footer.replaceChildren();
  footer.hidden = !projection.details.length;
  if (footer.hidden) return;
  const text = document.createElement("span");
  text.textContent = projection.visible.join(" · ");
  if (projection.normal) text.className = "normal";
  footer.append(text);
  for (const logo of projection.logos) {
    const picture = document.createElement("picture");
    if (logo.darkSrc && images[logo.darkSrc]) {
      const source = document.createElement("source");
      source.media = "(prefers-color-scheme: dark)";
      source.srcset = images[logo.darkSrc] ?? "";
      picture.append(source);
    }
    const img = document.createElement("img");
    img.alt = logo.name;
    img.height = 18;
    const src = images[logo.src];
    if (src) img.src = src;
    picture.append(img);
    footer.append(picture, " " + logo.href + " ");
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
}
