"use client";

import CheckIcon from "@mui/icons-material/Check";
import CloseIcon from "@mui/icons-material/Close";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import Link from "@mui/material/Link";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import { formatPaymentMethodLabel, safeHref } from "@openmapx/core";
import {
  contributorsForField,
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { osmListLabels, useOsmValueLabel } from "@/lib/useOsmValueLabel";
import { PanelSectionTitle } from "../shared/PanelSectionTitle";
import { buildExternalRefs, type ExternalRef } from "./externalIdLinks";
import { copyActionSx, PlaceCopyButton } from "./PlaceCopyButton";
import { usePlaceFactLabel } from "./usePlaceFactLabel";

interface Props {
  place: Place;
  isLoading: boolean;
}

interface TagEntry {
  key: string;
  label: string;
  value: string;
}

function TagItem({ entry }: { entry: TagEntry }) {
  const osmLabel = useOsmValueLabel();
  const { key, label, value } = entry;
  const isYes = value === "yes";
  const isNo = value === "no";

  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mb: 0.5 }}>
      {isYes ? (
        <CheckIcon fontSize="inline" sx={{ color: "success.main", flexShrink: 0 }} />
      ) : isNo ? (
        <CloseIcon fontSize="inline" sx={{ color: "text.secondary", flexShrink: 0 }} />
      ) : (
        <CheckIcon fontSize="inline" sx={{ color: "text.secondary", flexShrink: 0 }} />
      )}
      <Typography
        variant="body2"
        sx={{ color: isNo ? "text.secondary" : "text.primary", wordBreak: "break-word" }}
      >
        {label}
        {!isYes && !isNo && (
          <Typography
            component="span"
            variant="body2"
            sx={{
              color: "text.secondary",
            }}
          >
            {" "}
            (
            {osmListLabels(value, (part) =>
              osmLabel(key === "kerb" ? "kerb" : "answer", part),
            ).join(", ")}
            )
          </Typography>
        )}
      </Typography>
    </Box>
  );
}

interface TagGroup {
  labelKey: string;
  entries: TagEntry[];
}

function useTagGroups(tags: Record<string, string>): TagGroup[] {
  const t = useTranslations("place");
  const osmLabel = useOsmValueLabel();
  const locale = useLocale();

  const entry = (key: string, label: string): TagEntry[] => {
    const value = tags[key];
    return value && value !== "unknown" ? [{ key, label, value }] : [];
  };
  /** Every `prefix:name` tag but texts, those that do not apply last. */
  const prefixed = (prefix: string, fallback?: (name: string) => string) =>
    Object.keys(tags)
      .filter((key) => key.startsWith(`${prefix}:`) && key.split(":").length === 2)
      .filter((key) => !/:(?:note|description)$/.test(key))
      .flatMap((key) => entry(key, osmLabel(prefix, key.slice(prefix.length + 1), fallback)))
      .sort(
        (a, b) =>
          Number(a.value === "no") - Number(b.value === "no") ||
          a.label.localeCompare(b.label, locale),
      );

  return [
    {
      labelKey: "accessibility",
      entries: [...entry("tactile_paving", t("tactilePaving")), ...entry("kerb", t("kerb"))],
    },
    { labelKey: "paymentMethods", entries: prefixed("payment", formatPaymentMethodLabel) },
    { labelKey: "foodAndDrink", entries: prefixed("diet") },
    { labelKey: "recycling", entries: prefixed("recycling") },
  ].filter((group) => group.entries.length > 0);
}

function ExternalRefRow({ ref }: { ref: ExternalRef }) {
  const t = useTranslations("place");
  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1,
        py: 0.5,
        minWidth: 0,
        ...copyActionSx,
      }}
    >
      <Typography
        variant="caption"
        sx={{
          color: "text.secondary",
          flexShrink: 0,
          minWidth: 92,
        }}
      >
        {ref.label}
      </Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        {ref.url ? (
          <Box sx={{ minWidth: 0 }}>
            <Link
              href={safeHref(ref.url)}
              target="_blank"
              rel="noopener noreferrer"
              underline="hover"
              variant="body2"
              title={ref.value}
              sx={{
                display: "inline-flex",
                alignItems: "center",
                gap: 0.5,
                color: "text.primary",
                wordBreak: "break-word",
              }}
            >
              {t("openExternalReference", { platform: ref.label })}
              <OpenInNewIcon fontSize="inline" sx={{ color: "text.secondary" }} />
            </Link>
            <Typography
              variant="caption"
              sx={{
                color: "text.secondary",
                display: "block",
                wordBreak: "break-all",
              }}
            >
              {ref.value}
            </Typography>
          </Box>
        ) : (
          <Typography variant="body2" sx={{ wordBreak: "break-all" }}>
            {ref.value}
          </Typography>
        )}
      </Box>
      <PlaceCopyButton value={ref.value} />
    </Box>
  );
}

export function PlaceInfoTab({ place, isLoading }: Props) {
  const t = useTranslations("place");
  const factLabel = usePlaceFactLabel();
  const [rawTagsExpanded, setRawTagsExpanded] = useState(false);
  const infoDescription = place.wikipediaExtract ?? place.description;
  const hasDescription = Boolean(infoDescription);
  const hasFacts = Boolean(place.facts?.length);
  const hasOsmTags = Boolean(place.osmTags && Object.keys(place.osmTags).length > 0);
  const externalRefs = buildExternalRefs(place.ids, place.coordinates);
  const hasExternalRefs = externalRefs.length > 0;
  const osmGroups = useTagGroups(place.osmTags ?? {});
  const displayedTagKeys = rawTagsExpanded
    ? Object.keys(place.osmTags ?? {})
    : osmGroups.flatMap((group) => group.entries.map((entry) => entry.key));
  const placeAttributions = snapshotContributors(
    hasDescription
      ? contributorsForField(place, place.wikipediaExtract ? "wikipediaExtract" : "description")
      : [],
    contributorsForRecords(place.facts ?? []),
    ...displayedTagKeys.map((key) => contributorsForField(place, `osmTags.${key}`)),
    ...externalRefs.map((ref) =>
      contributorsForField(place, place.ids[ref.scheme] ? `ids.${ref.scheme}` : "coordinates"),
    ),
  );
  const hasAnyContent =
    hasDescription || hasFacts || hasOsmTags || hasExternalRefs || placeAttributions.length > 0;

  if (isLoading && !hasAnyContent) {
    return (
      <Box sx={{ px: 2, pt: 2, pb: 2 }}>
        {[0, 1, 2].map((i) => (
          <Box key={i} sx={{ mb: 2.5 }}>
            <Skeleton variant="text" width="40%" height={20} sx={{ mb: 1 }} />
            <Skeleton variant="text" width="65%" />
            <Skeleton variant="text" width="55%" />
            <Skeleton variant="text" width="70%" />
          </Box>
        ))}
      </Box>
    );
  }

  if (!hasAnyContent) {
    return (
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 1,
          py: 4,
          px: 2,
          color: "text.secondary",
        }}
      >
        <InfoOutlinedIcon sx={{ fontSize: 40, opacity: 0.35 }} />
        <Typography
          variant="body2"
          sx={{
            fontWeight: 500,
          }}
        >
          {t("noAdditionalInfo")}
        </Typography>
        <Typography variant="caption" align="center">
          {t("noOsmAttributes")}
        </Typography>
      </Box>
    );
  }

  const showDividerBeforeOsm = hasDescription || hasFacts;

  return (
    <Box sx={{ pb: 2 }}>
      {/* Description — Wikipedia extract preferred, Wikidata description as fallback */}
      {hasDescription && (
        <Box sx={{ px: 2, pt: 2, pb: 1.5 }}>
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
            }}
          >
            {infoDescription}
          </Typography>
        </Box>
      )}
      {/* Wikidata facts */}
      {hasFacts && (
        <>
          {hasDescription && <Divider />}
          <Box sx={{ px: 2, pt: 1.5, pb: 1 }}>
            <PanelSectionTitle>{t("aboutThisPlace")}</PanelSectionTitle>
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                columnGap: 1,
              }}
            >
              {place.facts?.map(({ label, value }) => (
                <Box key={label} sx={{ display: "flex", flexDirection: "column", mb: 0.75 }}>
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {factLabel(label)}
                  </Typography>
                  <Typography variant="body2" sx={{ wordBreak: "break-word" }}>
                    {value}
                  </Typography>
                </Box>
              ))}
            </Box>
          </Box>
        </>
      )}
      {/* OSM attribute groups */}
      {osmGroups.map((group, idx) => (
        <Box key={group.labelKey}>
          {(idx === 0 ? showDividerBeforeOsm : true) && <Divider />}
          <Box sx={{ px: 2, pt: 1.5, pb: 1 }}>
            <PanelSectionTitle>{t(group.labelKey)}</PanelSectionTitle>
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                columnGap: 1,
              }}
            >
              {group.entries.map((entry) => (
                <TagItem key={entry.key} entry={entry} />
              ))}
            </Box>
          </Box>
        </Box>
      ))}
      {/* External references */}
      {hasExternalRefs && (
        <>
          {(hasDescription || hasFacts || osmGroups.length > 0) && <Divider />}
          <Box sx={{ px: 2, pt: 1.5, pb: 1 }}>
            <PanelSectionTitle>{t("externalReferences")}</PanelSectionTitle>
            <Box sx={{ display: "flex", flexDirection: "column" }}>
              {externalRefs.map((ref) => (
                <ExternalRefRow key={ref.scheme} ref={ref} />
              ))}
            </Box>
          </Box>
        </>
      )}
      {placeAttributions.length > 0 && (
        <AttributionStrip
          divider={hasDescription || hasFacts || osmGroups.length > 0 || hasExternalRefs}
          attributions={placeAttributions}
          variant="panel-header"
          label={t("dataSources")}
        />
      )}
      {hasOsmTags && (
        <>
          {(hasDescription || hasFacts || osmGroups.length > 0 || hasExternalRefs) && <Divider />}
          <Box
            component="button"
            type="button"
            aria-expanded={rawTagsExpanded}
            onClick={() => setRawTagsExpanded((expanded) => !expanded)}
            sx={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              px: 2,
              py: 1.5,
              border: 0,
              bgcolor: "transparent",
              color: "text.primary",
              textAlign: "left",
              cursor: "pointer",
              "&:hover": { bgcolor: "action.hover" },
              "&:focus-visible": {
                outline: "2px solid",
                outlineColor: "primary.main",
                outlineOffset: -2,
              },
            }}
          >
            <Typography component="span" variant="subtitle2" sx={{ fontWeight: 600 }}>
              {t("allOpenStreetMapTags")}
            </Typography>
            <ExpandMoreIcon
              fontSize="small"
              sx={{
                color: "text.secondary",
                transform: rawTagsExpanded ? "rotate(180deg)" : "none",
              }}
            />
          </Box>
          {rawTagsExpanded && (
            <Box component="dl" sx={{ mx: 2, my: 0, pb: 1.5 }}>
              {Object.entries(place.osmTags ?? {})
                .sort(([first], [second]) => first.localeCompare(second))
                .map(([key, value]) => (
                  <Box
                    key={key}
                    sx={{
                      display: "grid",
                      gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                      gap: 1,
                      py: 0.5,
                    }}
                  >
                    <Typography
                      component="dt"
                      variant="caption"
                      sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
                    >
                      {key}
                    </Typography>
                    <Typography
                      component="dd"
                      variant="body2"
                      sx={{ m: 0, overflowWrap: "anywhere" }}
                    >
                      {value}
                    </Typography>
                  </Box>
                ))}
            </Box>
          )}
        </>
      )}
    </Box>
  );
}
