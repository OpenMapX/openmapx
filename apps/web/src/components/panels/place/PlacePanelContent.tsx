"use client";

import { useMergedPlace, usePlaceStore } from "@openmapx/core";
import { useLocale } from "next-intl";
import { PlaceDetailContent } from "./PlaceDetailContent";

export function PlacePanelContent() {
  const selectedPlace = usePlaceStore((s) => s.selectedPlace);
  const locale = useLocale();
  const { place, isLoading } = useMergedPlace(selectedPlace, locale);

  if (!place) return null;

  return <PlaceDetailContent place={place} isLoading={isLoading} />;
}
