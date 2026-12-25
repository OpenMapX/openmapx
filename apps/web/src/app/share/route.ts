import { MAP_INTENT_PARAMS } from "@openmapx/core/map-link-params";
import { type NextRequest, NextResponse } from "next/server";

/**
 * Web Share Target endpoint. The manifest's share_target.action points here, so
 * the OS dispatches incoming shares (text/URL/title) into this handler.
 *
 * The share is passed on to the home page in a `query` parameter, with every
 * link on a line of its own; ShareIntentHandler reads it there.
 */

const LINK = /https?:\/\/\S+/g;

/** Returns the trimmed value, or null for missing/empty/whitespace-only params. */
function nonBlank(params: URLSearchParams, key: string): string | null {
  const raw = params.get(key);
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sharedText(params: URLSearchParams): string | null {
  const title = nonBlank(params, "title");
  // Many apps bundle "name — link" into the text instead of using the url field.
  const lines = [nonBlank(params, "text"), nonBlank(params, "url")]
    .flatMap((part) => part?.replace(LINK, "\n$&\n").split("\n") ?? [])
    .map((line) => line.trim())
    .filter(Boolean);
  const words = lines.filter((line) => !line.match(LINK));
  // The title often repeats the text, so it only stands in for a missing one.
  if (title && words.length === 0) lines.unshift(title);
  return [...new Set(lines)].join("\n") || null;
}

export function GET(request: NextRequest) {
  const query = sharedText(request.nextUrl.searchParams);
  const target = new URL("/", request.nextUrl.origin);
  if (query) target.searchParams.set(MAP_INTENT_PARAMS.query, query);
  return NextResponse.redirect(target, 303);
}
