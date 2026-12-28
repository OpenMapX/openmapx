import { escapeHtml, sanitizeUrl } from "@openmapx/core";
import { readableTextOn } from "@openmapx/core/theme";
import type { PopupContent, PopupTag } from "@openmapx/web-sdk";

export type { PopupContent, PopupTag, PopupTone } from "@openmapx/web-sdk";

/** A map colour as an inline background; anything else than a hex colour is dropped. */
export function popupColor(color: string | undefined): string | undefined {
  return color && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color) ? color : undefined;
}

function element(name: string, text: string, tag: "div" | "span" | "p" = "div"): string {
  return `<${tag} class="omx-overlay-popup__${name}">${escapeHtml(text)}</${tag}>`;
}

function figureHtml(figure: PopupContent["figure"]): string {
  if (!figure) return "";
  const color = popupColor(figure.color);
  const style = color ? ` style="background:${color};color:${readableTextOn(color)}"` : "";
  return `<span class="omx-overlay-popup__figure"${style}>${escapeHtml(figure.text)}</span>`;
}

function tagHtml({ text, tone = "neutral", color }: PopupTag): string {
  const dot = popupColor(color);
  return `<span class="omx-overlay-popup__tag omx-overlay-popup__tag--${escapeHtml(tone)}">${
    dot ? `<span class="omx-overlay-popup__dot" style="background:${dot}"></span>` : ""
  }${escapeHtml(text)}</span>`;
}

/** The pages a popup links to, without those whose address is not `http(s)`. */
export function popupLinks(links: PopupContent["links"]): { label: string; href: string }[] {
  return (links ?? []).flatMap(({ label, href }) => {
    return sanitizeUrl(href) ? [{ label, href }] : [];
  });
}

function contentHtml(content: PopupContent): string {
  const tags = (content.tags ?? []).filter((tag) => tag.text);
  return [
    `<div class="omx-overlay-popup__header">${figureHtml(content.figure)}<div>${element("title", content.title)}${
      content.subtitle ? element("subtitle", content.subtitle) : ""
    }</div></div>`,
    tags.length > 0
      ? `<div class="omx-overlay-popup__chips">${tags.map(tagHtml).join("")}</div>`
      : "",
    ...(content.facts ?? []).filter(Boolean).map((fact) => element("fact", fact)),
    ...(content.rows ?? [])
      .filter((row) => row.value)
      .map(
        (row) =>
          `<div class="omx-overlay-popup__row">${element("label", row.label, "span")}${element("value", row.value, "span")}</div>`,
      ),
    content.text
      ? `<div class="omx-overlay-popup__block">${element("text", content.text, "p")}</div>`
      : "",
    ...(content.notes ?? []).filter(Boolean).map((note) => element("note", note)),
    ...popupLinks(content.links).map(
      ({ label, href }) =>
        `<a class="omx-overlay-popup__link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`,
    ),
  ].join("");
}

/**
 * A map popup as HTML for `Popup.setHTML`. Every popup that is not a list of
 * road incidents is built here (or with `PopupCard`, its React twin), so they
 * share one look, follow the colour scheme and escape what sources supply.
 * `creditsHtml` is the result of `buildPopupCreditsHtml`, already escaped.
 */
export function buildPopup(content: PopupContent, creditsHtml = ""): string {
  const footer = creditsHtml ? `<div class="omx-overlay-popup__footer">${creditsHtml}</div>` : "";
  return `<div class="omx-overlay-popup">${contentHtml(content)}${footer}</div>`;
}

/**
 * `buildPopup` for a spot with one or more entries, in the order given. Several
 * are listed in one card under `countLabel`, such as "3 alerts". The list takes
 * the focus that MapLibre would give to the first link, which scrolled it past
 * its beginning.
 */
export function buildPopupStack(contents: readonly PopupContent[], countLabel: string): string {
  const [only] = contents;
  if (only && contents.length === 1) return buildPopup(only);
  const sections = contents.map(
    (content) => `<div class="omx-overlay-popup__section">${contentHtml(content)}</div>`,
  );
  return `<div class="omx-overlay-popup omx-overlay-popup--stack" role="group" aria-label="${escapeHtml(countLabel)}" tabindex="0">${element("count", countLabel)}${sections.join("")}</div>`;
}
