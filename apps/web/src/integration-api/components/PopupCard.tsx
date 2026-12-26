"use client";

import { safeHref } from "@openmapx/core";
import { readableTextOn } from "@openmapx/core/theme";
import type { PopupCardProps } from "@openmapx/web-sdk";
import { popupColor, popupLinks } from "@/integration-api/map/popup";

/** A map popup rendered by React, with the parts and the look of `buildPopup`. */
export function PopupCard({
  title,
  figure,
  subtitle,
  tags = [],
  rows = [],
  facts = [],
  text,
  notes = [],
  links,
  children,
}: PopupCardProps) {
  const figureColor = popupColor(figure?.color);
  const shownTags = tags.filter((tag) => tag.text);
  return (
    <div className="omx-overlay-popup">
      <div className="omx-overlay-popup__header">
        {figure && (
          <span
            className="omx-overlay-popup__figure"
            style={
              figureColor
                ? { background: figureColor, color: readableTextOn(figureColor) }
                : undefined
            }
          >
            {figure.text}
          </span>
        )}
        <div>
          <div className="omx-overlay-popup__title">{title}</div>
          {subtitle && <div className="omx-overlay-popup__subtitle">{subtitle}</div>}
        </div>
      </div>
      {shownTags.length > 0 && (
        <div className="omx-overlay-popup__chips">
          {shownTags.map((tag) => (
            <span
              key={`${tag.tone}:${tag.text}`}
              className={`omx-overlay-popup__tag omx-overlay-popup__tag--${tag.tone ?? "neutral"}`}
            >
              {popupColor(tag.color) && (
                <span className="omx-overlay-popup__dot" style={{ background: tag.color }} />
              )}
              {tag.text}
            </span>
          ))}
        </div>
      )}
      {facts.filter(Boolean).map((fact) => (
        <div key={fact} className="omx-overlay-popup__fact">
          {fact}
        </div>
      ))}
      {rows
        .filter((row) => row.value)
        .map((row) => (
          <div key={`${row.label}:${row.value}`} className="omx-overlay-popup__row">
            <span className="omx-overlay-popup__label">{row.label}</span>
            <span className="omx-overlay-popup__value">{row.value}</span>
          </div>
        ))}
      {text && (
        <div className="omx-overlay-popup__block">
          <p className="omx-overlay-popup__text">{text}</p>
        </div>
      )}
      {notes.filter(Boolean).map((note) => (
        <div key={note} className="omx-overlay-popup__note">
          {note}
        </div>
      ))}
      {popupLinks(links).map(({ label, href }) => (
        <a
          key={href}
          className="omx-overlay-popup__link"
          href={safeHref(href)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {label}
        </a>
      ))}
      {children && <div className="omx-overlay-popup__footer">{children}</div>}
    </div>
  );
}
