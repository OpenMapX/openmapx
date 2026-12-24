"use client";

import PublicIcon from "@mui/icons-material/Public";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ListItemButton from "@mui/material/ListItemButton";
import Typography from "@mui/material/Typography";
import { type AutocompleteResult, useCapabilities } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useLocale, useTranslations } from "next-intl";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { useOnlineSearch } from "@/hooks/useOnlineSearch";
import { servedAttributions } from "@/lib/servedAttributions";

interface Props {
  query: string;
  onSelect: (row: AutocompleteResult) => void;
}

export function SearchCoverage(props: Props) {
  const { data, offers } = useCapabilities();
  const search = data?.features.search;
  const t = useTranslations("search");
  const locale = useLocale();
  // A search the server passes on to a hosted service on request still works then.
  if (!offers("geocoding") && !search?.online) {
    return (
      <Typography
        variant="caption"
        component="div"
        sx={{ px: 2, py: 1, color: "text.secondary", borderBottom: 1, borderColor: "divider" }}
      >
        {t("addressesNotOffered")}
      </Typography>
    );
  }
  if (!search || (!search.tachyon && !search.online)) return null;
  let coverage = t("unknownAddressCoverage");
  let countries: string | undefined;
  let regional = false;
  if (search.countries) {
    const names = new Intl.DisplayNames(locale, { type: "region" });
    const regions = search.countries
      .filter((code) => /^[A-Z]{2}$/.test(code))
      .map((code) => names.of(code) ?? code);
    coverage = !regions.length
      ? search.towns
        ? t("townsOnly")
        : t("unknownAddressCoverage")
      : regions.length > 4
        ? t("addressCountryCount", { count: regions.length })
        : t("addressCountries", { countries: regions.join(", ") });
    regional = regions.length > 0;
    if (regions.length > 4) countries = regions.join(", ");
    if (regions.length && search.towns) coverage += ` · ${t("worldTowns")}`;
  }
  return (
    <Box sx={{ px: 2, py: 1, borderBottom: 1, borderColor: "divider" }}>
      {search.tachyon && (
        <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>
          {countries ? (
            <details>
              <summary>{coverage}</summary>
              {countries}
            </details>
          ) : (
            coverage
          )}
          {regional && (
            <Box component="span" sx={{ display: "block" }}>
              {t("regionalResultsHint")}
            </Box>
          )}
        </Typography>
      )}
      {search.online === "overpass.ch" && <OnlineSearch key={props.query} {...props} />}
    </Box>
  );
}

function OnlineSearch({ query, onSelect }: Props) {
  const t = useTranslations("search");
  const lang = useLocale();
  const registry = useIntegrationRegistry();
  const { results, search } = useOnlineSearch(query, lang);
  const credits = Array.isArray(results) ? servedAttributions(registry, results) : [];
  return (
    <>
      <Button
        type="button"
        size="small"
        startIcon={<PublicIcon />}
        onClick={search}
        aria-disabled={results === "pending"}
        sx={{ ml: -0.5 }}
      >
        {t("searchOnlineOnce")}
      </Button>
      <Typography role="status" variant="caption" component="p" sx={{ color: "text.secondary" }}>
        {results === "pending"
          ? t("searchingOnline")
          : results === "failed"
            ? t("onlineUnavailable")
            : results?.length === 0
              ? t("onlineNoResults")
              : null}
      </Typography>
      {Array.isArray(results) &&
        results.map((row) => (
          <ListItemButton dense key={row.id} onClick={() => onSelect(row)} sx={{ px: 1 }}>
            <Typography variant="body2">{row.label}</Typography>
          </ListItemButton>
        ))}
      {credits.length > 0 && <AttributionStrip attributions={credits} variant="inline" />}
    </>
  );
}
