"use client";

import DirectionsIcon from "@mui/icons-material/Directions";
import LanguageIcon from "@mui/icons-material/Language";
import PhoneIcon from "@mui/icons-material/Phone";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import type {
  CategoryCardEnrichmentResponse,
  CategoryPlace,
  DistanceReference,
} from "@openmapx/core";
import {
  brandForPlaceLogo,
  categoryPlaceToPlace,
  contactValues,
  formatMeasurementDistance,
  isDisplayablePhoto,
  phoneHref,
  proxyImageUrl,
  resultDistanceMetres,
  safeHref,
  useOpeningHoursStore,
  useSettingsStore,
} from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { capitalizeWords } from "@openmapx/mobility-core/capitalize-words";
import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { memo, type ReactNode, useState } from "react";
import { placeBrandIdentity } from "@/components/map/CategoryResultMarkers";
import { selectResultAttributes } from "@/components/panels/category/resultAttributes";
import { PhotoAttribution } from "@/components/panels/place/PhotoAttribution";
import { BrandLogo } from "@/components/search/BrandLogo";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ResultItemName, ResultListItem, ResultRowSkeleton } from "@/components/ui/ResultListItem";
import { RADIUS } from "@/integration-api/runtime/theme";
import { routeFromOrTo } from "@/lib/locationActions";
import { getOneDecimalNumberFormat } from "@/lib/numberFormatCache";
import { openingHoursTone } from "@/lib/openingHoursTone";
import { useOpeningHoursText } from "@/lib/useOpeningHoursText";
import { useOsmValueLabel } from "@/lib/useOsmValueLabel";
import { plugFields, useStationText } from "@/lib/useStationText";

type CardSummary = CategoryCardEnrichmentResponse["results"][number];

export function categoryRatingSourceName(
  rating: NonNullable<CardSummary["rating"]>,
  registry: { findDataSource(id: string): { name: string } | undefined },
) {
  if (rating.contributors !== undefined)
    return (
      rating.contributors.find((receipt) => receipt.sourceId === rating.source)?.name ??
      rating.source
    );
  return registry.findDataSource(rating.source)?.name ?? rating.source;
}

/** Matches the card's exact branches and the capped attribute selector. Photos own their separate strip. */
export function categoryCardContributors(
  place: CategoryPlace,
  summary: CardSummary | undefined,
  distanceReference: DistanceReference | null,
) {
  const fields = [
    ...(place.name ? ["name"] : []),
    ...(place.category ? ["category"] : []),
    ...(place.address ? ["address"] : []),
    ...(resultDistanceMetres(distanceReference, place.coordinates) !== null ? ["coordinates"] : []),
    ...selectResultAttributes(place.osmTags).flatMap((attribute) =>
      attribute.kind === "plugs" ? plugFields(attribute.plugs) : `osmTags.${attribute.tag}`,
    ),
    ...(place.openingHoursInfo?.status
      ? ["openingHours", "openingHoursInfo"]
      : place.isOpen !== undefined
        ? ["isOpen"]
        : []),
  ];
  return snapshotContributors(
    contributorsForRecordFields(place, fields),
    summary?.rating?.contributors ?? [],
  );
}

function ResultQuickActions({ place }: { place: CategoryPlace }) {
  const tp = useTranslations("place");
  const website = place.website ? safeHref(place.website) : undefined;
  const [phone] = contactValues(place.phone);
  const pill = { flexShrink: 0, whiteSpace: "nowrap" } as const;
  return (
    <Box
      sx={{
        display: { xs: "flex", sm: "none" },
        gap: 1,
        px: 2,
        pb: 1.25,
        overflowX: "auto",
        scrollbarWidth: "none",
        "&::-webkit-scrollbar": { display: "none" },
      }}
    >
      <Button
        size="small"
        variant="tonal"
        startIcon={<DirectionsIcon />}
        aria-label={tp("directionsTo", { name: place.name })}
        onClick={() =>
          routeFromOrTo("destination", place.coordinates, place.name, categoryPlaceToPlace(place))
        }
        sx={pill}
      >
        {tp("directions")}
      </Button>
      {phone && (
        <Button
          size="small"
          variant="tonal"
          startIcon={<PhoneIcon />}
          href={phoneHref(phone)}
          sx={pill}
        >
          {tp("call")}
        </Button>
      )}
      {website && (
        <Button
          size="small"
          variant="tonal"
          startIcon={<LanguageIcon />}
          href={website}
          target="_blank"
          rel="noopener noreferrer"
          sx={pill}
        >
          {tp("website")}
        </Button>
      )}
    </Box>
  );
}

export const PlaceResultRow = memo(function PlaceResultRow({
  place,
  summary,
  isHovered,
  onSelect,
  onHover,
  onHoverEnd,
  brandLogos,
  distanceReference,
  footer,
  loading = false,
}: {
  place: CategoryPlace;
  summary?: CardSummary;
  isHovered?: boolean;
  onSelect: (place: CategoryPlace) => void;
  onHover?: (id: string) => void;
  onHoverEnd?: () => void;
  /** QID -> Commons logo filename, resolved once for the whole result list. */
  brandLogos?: Map<string, import("@openmapx/core").BrandDetail | undefined>;
  distanceReference: DistanceReference | null;
  footer?: ReactNode;
  loading?: boolean;
}) {
  const tp = useTranslations("place");
  const locale = useLocale();
  const registry = useIntegrationRegistry();
  const tc = useTranslations("common");
  const tcat = useTranslations("category");
  const osmLabel = useOsmValueLabel();
  const units = useSettingsStore((s) => s.units);
  const ohText = useOpeningHoursText();
  const station = useStationText();
  const openNow = useOpeningHoursStore((s) => s.openingHoursFilter === "open_now");
  const hoursText = useTranslations("openingHours");
  const distanceMetres = resultDistanceMetres(distanceReference, place.coordinates);
  const attributes = selectResultAttributes(place.osmTags);
  const kind =
    place.categoryLabel ??
    (place.category ? capitalizeWords(place.category.replace(/_/g, " ")) : undefined);
  // A place without a name already goes by its kind.
  const tagLabel = kind === place.name ? undefined : kind;
  const brandIdentity = placeBrandIdentity(place);
  const photo = summary?.photo && isDisplayablePhoto(summary.photo) ? summary.photo : undefined;
  const photoUrl = photo?.thumbnailUrl ?? photo?.url;
  const [failedPhotoUrl, setFailedPhotoUrl] = useState<string | null>(null);
  const showPhoto = Boolean(photoUrl && failedPhotoUrl !== photoUrl);
  const rating = summary?.rating;
  // A hospital can name dozens; the place itself shows them all.
  const listed = (kind: string, values: string[]) => {
    const names = values.map((value) => osmLabel(kind, value));
    return names.length > 4
      ? tcat("valuesAndMore", { values: names.slice(0, 3).join(", "), count: names.length - 3 })
      : names.join(", ");
  };

  const renderCard = (mark?: ReactNode, credits?: ReactNode) => (
    <>
      <ResultListItem
        onClick={() => onSelect(place)}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") onHover?.(place.id);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") onHoverEnd?.();
        }}
        selected={isHovered}
        hoverBg="var(--omx-hover-bg)"
        bottomPadding={showPhoto ? 0.25 : undefined}
        label={loading ? place.name : undefined}
      >
        {loading ? (
          <ResultRowSkeleton />
        ) : (
          <>
            {showPhoto && photoUrl && (
              <Box
                component="img"
                src={proxyImageUrl(photoUrl)}
                alt=""
                loading="lazy"
                onError={() => setFailedPhotoUrl(photoUrl)}
                sx={{
                  width: 72,
                  height: 72,
                  objectFit: "cover",
                  borderRadius: RADIUS.field,
                  float: "right",
                  ml: 1,
                  mb: 0.5,
                }}
              />
            )}
            {mark ?? <ResultItemName>{place.name}</ResultItemName>}
            <Box
              sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, alignItems: "center", mb: 0.25 }}
            >
              {tagLabel && (
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                  }}
                >
                  {tagLabel}
                  {place.address && ","}
                </Typography>
              )}
              {place.address && (
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    overflowWrap: "anywhere",
                  }}
                >
                  {place.address}
                </Typography>
              )}
            </Box>
            {rating && (
              <Typography
                variant="caption"
                sx={{ color: "text.secondary", display: "block", mb: 0.25 }}
              >
                ★ {getOneDecimalNumberFormat(locale).format(rating.stars)} ({rating.count}{" "}
                {tp("ratedReviews")}, {categoryRatingSourceName(rating, registry)})
              </Typography>
            )}
            {(distanceMetres !== null || attributes.length > 0) && (
              <Box
                sx={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 0.75,
                  alignItems: "center",
                  minWidth: 0,
                  mb: 0.25,
                }}
              >
                {distanceMetres !== null && (
                  <Typography variant="caption" sx={{ color: "text.secondary", fontWeight: 600 }}>
                    {formatMeasurementDistance(distanceMetres, units, locale)}
                  </Typography>
                )}
                {attributes.map((attribute) => (
                  <Typography
                    key={attribute.kind}
                    variant="caption"
                    sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
                  >
                    {attribute.kind === "plugs"
                      ? station.plugsSummary(attribute.plugs)
                      : "values" in attribute
                        ? `${tcat(attribute.kind)}: ${listed(attribute.kind, attribute.values)}`
                        : attribute.kind === "outdoor_seating"
                          ? tp("outdoorSeating")
                          : attribute.kind === "wheelchair_yes"
                            ? tp("wheelchairYes")
                            : attribute.kind === "wheelchair_designated"
                              ? tp("wheelchairDesignated")
                              : tp("wheelchairLimited")}
                  </Typography>
                ))}
              </Box>
            )}
            {(() => {
              const hours = place.openingHoursInfo?.status ?? null;
              if (hours) {
                if (hours.isUnknown) {
                  return (
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>
                      {ohText.state(hours)}
                    </Typography>
                  );
                }
                const detail = ohText.detail(hours);
                return (
                  <Typography variant="body2" sx={{ color: "text.secondary" }}>
                    <Box component="span" sx={{ color: openingHoursTone(hours), fontWeight: 700 }}>
                      {ohText.state(hours)}
                    </Box>
                    {detail && (
                      <Box component="span" sx={{ ml: 0.75 }}>
                        {" "}
                        {detail}
                      </Box>
                    )}
                  </Typography>
                );
              }
              if (place.isOpen !== undefined) {
                return (
                  <Typography
                    variant="body2"
                    sx={{ color: place.isOpen ? "success.main" : "error.main", fontWeight: 700 }}
                  >
                    {place.isOpen ? tc("open") : tc("closed")}
                  </Typography>
                );
              }
              return openNow ? (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {hoursText("unconfirmed")}
                </Typography>
              ) : null;
            })()}
          </>
        )}
      </ResultListItem>
      {/* A phone's quick actions, as one scrollable row; desktop rows stay
          compact. Outside the row's own button, which can't contain another.
          Credits close the row, after anything the reader acts on. */}
      {!loading && <ResultQuickActions place={place} />}
      {footer && <Box sx={{ px: 2, pb: 0.75 }}>{footer}</Box>}
      <Box sx={{ px: 2 }}>
        <AttributionStrip
          placeList
          attributions={categoryCardContributors(place, summary, distanceReference)}
          variant="inline"
        />
      </Box>
      {credits && (
        <Box sx={{ px: 2, pb: 0.75, color: "text.secondary", typography: "caption" }}>
          {credits}
        </Box>
      )}
      {showPhoto && photo && (
        <Box sx={{ px: 2, pb: 0.75, color: "text.secondary", typography: "caption" }}>
          <PhotoAttribution key={photo.url} photo={photo} color="currentColor" thumbnail />
        </Box>
      )}
    </>
  );
  return brandIdentity ? (
    <BrandLogo
      brand={brandForPlaceLogo(
        place,
        brandLogos?.get(brandIdentity.qid),
        brandIdentity.qid,
        brandIdentity.kind,
      )}
      size={20}
      render={({ mark, credits }) => renderCard(mark, credits)}
    >
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <ResultItemName>{place.name}</ResultItemName>
      </Box>
    </BrandLogo>
  ) : (
    renderCard()
  );
});
