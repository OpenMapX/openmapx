import type { Attribution } from "@openmapx/mobility-core/attribution";
import { buildAttributionPresentation, parseAttributionHtml } from "./attribution-api";

export type AttributionNotice = ReturnType<typeof parseAttributionHtml>;

/** The full notice and links of every receipt, for a file read outside the app. */
export function attributionNotices(receipts: readonly Attribution[]): AttributionNotice[] {
  return receipts.map((receipt) =>
    parseAttributionHtml(buildAttributionPresentation(receipt, "content").fullHtml),
  );
}

/** Plain text of the notices, one line per notice and link. */
export function attributionNoticesText(notices: readonly AttributionNotice[]): string {
  return notices
    .flatMap(({ text, links }) => [text, ...links.map((link) => `${link.label}: ${link.url}`)])
    .join("\n");
}
