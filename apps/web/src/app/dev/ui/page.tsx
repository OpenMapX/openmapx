import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Gallery } from "./Gallery";

export const metadata: Metadata = { title: "UI parts", robots: { index: false } };

/**
 * Every shared UI part in both colour schemes, for development. A production
 * build answers "not found", unless the browser journeys ask for the page.
 */
export default function UiGalleryPage() {
  const shown = process.env.NODE_ENV !== "production" || process.env.OPENMAPX_UI_GALLERY === "1";
  if (!shown) notFound();
  return <Gallery />;
}
