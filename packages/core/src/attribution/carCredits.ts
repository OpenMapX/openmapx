import { isSafeAttributionUrl } from "@openmapx/mobility-core/licensing";
import { type AttributionPresentation, parseAttributionHtml } from "./attribution";
import { staticAttributionText } from "./attribution-html";
import { projectAttributionPresentations } from "./attribution-presentation";

export function supportsStaticCarCredit(detail: AttributionPresentation["detail"]): boolean {
  // These products' interactive/account-dependent display terms have no
  // approved static exception. A visible URL cannot satisfy a click obligation.
  if (
    detail &&
    /^(maptiler|openweather(?:map)?|open-meteo(?:-.*)?|rainviewer|stadia-maps|stadia)$/i.test(
      detail.sourceId,
    )
  )
    return false;
  const requirements = [
    detail?.notes,
    detail?.attributionText,
    ...(detail?.licensing?.declarations ?? []).map((declaration) => declaration.text),
    ...(detail?.licensing?.bindings ?? []).flatMap((binding) => [
      binding.attribution?.reason,
      binding.notice,
      ...(binding.conditions ?? []),
    ]),
  ];
  if (
    requirements.some(
      (text) => text && /clickable|hyperlink|backlink|interactive.only|anklickbar/i.test(text),
    )
  )
    return false;
  return true;
}

/** The car has no details action. Keep the whole receipt, including any independently
 * required visible minimum and branding destination, or refuse the projection. */
export function carCreditText(
  entries: readonly AttributionPresentation[],
  logoDestinations: readonly string[] = [],
): string | null {
  if (!entries.every(({ detail }) => supportsStaticCarCredit(detail))) return null;
  const group = projectAttributionPresentations(entries);
  const fragments = [...group.fullHtml];
  const full = parseAttributionHtml(fragments.join(" | "));
  for (const minimum of group.visible) {
    const { text, links } = parseAttributionHtml(minimum.html);
    if (
      !full.text.includes(text) ||
      !links.every((link) => full.links.some((l) => l.url === link.url && l.label === link.label))
    )
      fragments.push(minimum.html);
  }
  const html = fragments.join(" | ");
  const links = new Set(parseAttributionHtml(html).links.map((link) => link.url));
  const other = [...new Set(logoDestinations)].filter((url) => !links.has(url));
  if (!other.every(isSafeAttributionUrl)) return null;
  const text = [staticAttributionText(html), ...other].filter(Boolean).join(" | ");
  // Direction overrides and nonprinting controls could disguise a required destination.
  if (/\p{Cc}|\p{Bidi_Control}/u.test(text) || (entries.length && !text.trim())) return null;
  return text;
}
