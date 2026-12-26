"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Divider from "@mui/material/Divider";
import FormControlLabel from "@mui/material/FormControlLabel";
import Paper from "@mui/material/Paper";
import Typography from "@mui/material/Typography";
import type { CategoryFacet } from "@openmapx/core";
import { isTagValueFacet, useCategoryFacetStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { FilterChip } from "@/components/ui/FilterChip";
import Popover from "@/components/ui/Popover";
import { BRAND } from "@/integration-api/runtime/theme";
import { useOsmValueLabel } from "@/lib/useOsmValueLabel";

interface Props {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  /** Panel-placement facets applicable to the active category. */
  facets: CategoryFacet[];
  /** The values each facet of OSM values finds in the current results, by facet id. */
  valueOptions: Readonly<Record<string, readonly string[]>>;
  /** Brands present in the current results; selected QIDs are retained after panning. */
  brandOptions: { qid: string; name: string; count: number }[];
}

/** A titled group of chips to choose any number of values from. */
function ChipSection({
  title,
  options,
  selected,
  onChange,
}: {
  title: string;
  options: { value: string; label: string }[];
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  return (
    <>
      <Divider />
      <Box sx={{ px: 2, pt: 1.25, pb: 1 }}>
        <Typography variant="body2" sx={{ fontWeight: 600, mb: 1 }}>
          {title}
        </Typography>
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
          {options.map(({ value, label }) => (
            <FilterChip
              key={value}
              label={label}
              size="small"
              onClick={() =>
                onChange(
                  selected.includes(value)
                    ? selected.filter((v) => v !== value)
                    : [...selected, value],
                )
              }
              selected={selected.includes(value)}
            />
          ))}
        </Box>
      </Box>
    </>
  );
}

export function CategoryFiltersPanel({
  anchorEl,
  onClose,
  facets,
  valueOptions,
  brandOptions,
}: Props) {
  const t = useTranslations("category");
  const tc = useTranslations("common");
  const locale = useLocale();
  const osmLabel = useOsmValueLabel();
  const selections = useCategoryFacetStore((s) => s.selections);
  const toggleFacet = useCategoryFacetStore((s) => s.toggleFacet);
  const setMultiFacet = useCategoryFacetStore((s) => s.setMultiFacet);
  const clearFacets = useCategoryFacetStore((s) => s.clearFacets);

  const toggleFacets = facets.filter((f) => f.type === "toggle");
  const ungroupedToggles = toggleFacets.filter((f) => !f.group);
  const groupedToggles = toggleFacets.filter((f) => f.group);
  const groupOrder = [...new Set(groupedToggles.map((f) => f.group as string))];
  const brandFacet = facets.find((f) => f.id === "brand");
  const selectedBrands = brandFacet ? (selections.brand ?? []) : [];
  // Selected values stay among the choices, so a selection stays visible (and
  // removable) after panning away from the places it came from.
  const displayedBrands = [
    ...brandOptions.map(({ qid, name, count }) => ({ value: qid, label: `${name} (${count})` })),
    ...selectedBrands
      .filter((qid) => !brandOptions.some((option) => option.qid === qid))
      .map((qid) => ({ value: qid, label: qid })),
  ];
  const displayedValues = (facet: CategoryFacet) =>
    [...new Set([...(valueOptions[facet.id] ?? []), ...(selections[facet.id] ?? [])])]
      .map((value) => ({ value, label: osmLabel(facet.id, value) }))
      .sort((a, b) => a.label.localeCompare(b.label, locale));

  const renderToggle = (facet: CategoryFacet) => (
    <FormControlLabel
      key={facet.id}
      control={
        <Checkbox
          checked={(selections[facet.id]?.length ?? 0) > 0}
          onChange={() => toggleFacet(facet.id)}
          size="small"
          sx={{ color: BRAND, "&.Mui-checked": { color: BRAND }, py: 0.5 }}
        />
      }
      label={<Typography variant="body2">{t(facet.id)}</Typography>}
      sx={{ ml: -0.5, mr: 0 }}
    />
  );

  return (
    <Popover
      open={Boolean(anchorEl)}
      anchorEl={anchorEl}
      onClose={onClose}
      anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
      transformOrigin={{ vertical: "top", horizontal: "left" }}
      sx={{ mt: 0.5 }}
    >
      <Paper
        elevation={3}
        sx={{
          width: 320,
          maxWidth: "calc(100vw - 24px)",
          maxHeight: "70vh",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {ungroupedToggles.length > 0 && (
          <Box sx={{ px: 2, pt: 1.5, pb: 1, display: "flex", flexDirection: "column" }}>
            {ungroupedToggles.map(renderToggle)}
          </Box>
        )}

        {groupOrder.map((group) => (
          <Box key={group}>
            <Divider />
            <Box sx={{ px: 2, pt: 1.25, pb: 1 }}>
              <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                {t(group)}
              </Typography>
              <Box sx={{ display: "flex", flexDirection: "column" }}>
                {groupedToggles.filter((f) => f.group === group).map(renderToggle)}
              </Box>
            </Box>
          </Box>
        ))}

        {facets.filter(isTagValueFacet).map((facet) => (
          <ChipSection
            key={facet.id}
            title={t(facet.id)}
            options={displayedValues(facet)}
            selected={selections[facet.id] ?? []}
            onChange={(values) => setMultiFacet(facet.id, values)}
          />
        ))}

        {brandFacet && displayedBrands.length > 0 && (
          <ChipSection
            title={t("brand")}
            options={displayedBrands}
            selected={selectedBrands}
            onChange={(values) => setMultiFacet("brand", values)}
          />
        )}

        <Divider />
        <Box sx={{ display: "flex", justifyContent: "flex-end", gap: 1, px: 2, py: 1 }}>
          <Button
            variant="text"
            size="small"
            onClick={() => clearFacets(facets.map((f) => f.id))}
            sx={{ color: "text.secondary" }}
          >
            {tc("clear")}
          </Button>
          <Button variant="text" size="small" onClick={onClose}>
            {tc("done")}
          </Button>
        </Box>
      </Paper>
    </Popover>
  );
}
