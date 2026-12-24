"use client";

import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import Box from "@mui/material/Box";
import ButtonBase from "@mui/material/ButtonBase";
import Checkbox from "@mui/material/Checkbox";
import FormControlLabel from "@mui/material/FormControlLabel";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { CoverageDomain, CoverageRegionsResponse } from "@openmapx/core/coverage";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { CoverageStatus } from "./CoverageStatus";
import { useRegionLabel } from "./useRegionLabel";

export const COVERAGE_MATRIX_DOMAINS: readonly CoverageDomain[] = [
  "addresses",
  "pois",
  "transit",
  "ev",
  "parking",
  "fuel",
  "cameras",
  "traffic",
];

export function RegionCoverageMatrix({
  data,
  selectedRegionId,
  onSelect,
  onPageChange,
}: {
  data: CoverageRegionsResponse;
  selectedRegionId?: string;
  onSelect: (regionId: string, domain?: CoverageDomain) => void;
  onPageChange?: (offset: number) => void;
}) {
  const t = useTranslations("adminCoverage");
  const format = useAdminFormat();
  const regionLabel = useRegionLabel();
  const [gaps, setGaps] = useState(false);

  return (
    <Paper component="section" variant="outlined" aria-labelledby="coverage-matrix-heading">
      <Stack sx={{ px: 1.5, py: 1.25, gap: 0.25 }}>
        <Typography id="coverage-matrix-heading" component="h2" variant="subtitle1">
          {t("matrix.title")}
        </Typography>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("matrix.description")}
        </Typography>
      </Stack>
      <TableContainer
        tabIndex={0}
        role="region"
        aria-label={t("matrix.ariaLabel")}
        sx={{
          display: { xs: "none", sm: "block" },
          overflowX: "auto",
          scrollPaddingInlineStart: 165,
          "& tr > th:first-of-type": {
            position: "sticky",
            left: 0,
            zIndex: 1,
            bgcolor: "background.paper",
            borderRight: 1,
            borderColor: "divider",
            width: 160,
            maxWidth: 160,
          },
          "& .MuiTableCell-root": { px: 0.75 },
          "& tbody button:hover": { bgcolor: "action.hover" },
          "& tbody td button": { width: "100%", minHeight: 48, whiteSpace: "nowrap" },
          "& tbody td:not(:last-child)": { px: 0.375 },
        }}
      >
        <Table size="small" aria-label={t("matrix.ariaLabel")} sx={{ minWidth: 780 }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ minWidth: 160 }}>{t("matrix.region")}</TableCell>
              {COVERAGE_MATRIX_DOMAINS.map((domain) => (
                <TableCell key={domain} align="center" sx={{ minWidth: 89 }}>
                  {t(`domain.${domain}`)}
                </TableCell>
              ))}
              <TableCell align="right">{t("matrix.sources")}</TableCell>
              <TableCell align="right">{t("matrix.attention")}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {data.regions.map((row) => {
              const selected = row.region.key === selectedRegionId;
              return (
                <TableRow
                  key={row.region.key}
                  selected={selected}
                  sx={{ "&:last-child td": { borderBottom: 0 } }}
                >
                  <TableCell component="th" scope="row">
                    <ButtonBase
                      component="button"
                      onClick={() => onSelect(row.region.key)}
                      aria-description={t("matrix.selectRegion", {
                        region: regionLabel(row.region),
                      })}
                      sx={{
                        display: "flex",
                        width: "100%",
                        justifyContent: "flex-start",
                        textAlign: "left",
                        borderRadius: RADIUS.card,
                        p: 0.5,
                        "&:focus-visible": { outline: "2px solid", outlineColor: "primary.main" },
                      }}
                    >
                      <Box sx={{ minWidth: 0 }}>
                        <Typography variant="body2" sx={{ fontWeight: 650 }} noWrap>
                          {regionLabel(row.region)}
                        </Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }} noWrap>
                          {row.region.key}
                        </Typography>
                      </Box>
                      <ArrowForwardIcon
                        fontSize="inline"
                        sx={{ ml: "auto", color: "text.disabled" }}
                      />
                    </ButtonBase>
                  </TableCell>
                  {COVERAGE_MATRIX_DOMAINS.map((domain) => {
                    const summary = row.domains[domain];
                    const total =
                      summary.operational + summary.limited + summary.unavailable + summary.unknown;
                    return (
                      <TableCell key={domain} align="center" sx={{ p: 0.5 }}>
                        <ButtonBase
                          component="button"
                          onClick={() => onSelect(row.region.key, domain)}
                          aria-description={t("matrix.selectDomain", {
                            region: regionLabel(row.region),
                            domain: t(`domain.${domain}`),
                            statusLabel: `${t(`status.${summary.status}`)} ${format.number(summary.operational)} / ${format.number(total)}`,
                          })}
                          sx={{
                            display: "inline-flex",
                            flexDirection: "column",
                            alignItems: "center",
                            gap: 0.25,
                            borderRadius: RADIUS.card,
                            py: 0.5,
                            px: 0.25,
                            "&:focus-visible": {
                              outline: "2px solid",
                              outlineColor: "primary.main",
                            },
                          }}
                        >
                          <Box component="span" sx={VISUALLY_HIDDEN}>
                            {t(`domain.${domain}`)} · {regionLabel(row.region)}
                          </Box>
                          <CoverageStatus status={summary.status} />
                          <Typography
                            component="span"
                            variant="caption"
                            sx={{ color: "text.secondary", fontVariantNumeric: "tabular-nums" }}
                          >
                            {format.number(summary.operational)} / {format.number(total)}
                          </Typography>
                        </ButtonBase>
                      </TableCell>
                    );
                  })}
                  <TableCell align="right">{format.number(row.sourceCount)}</TableCell>
                  <TableCell align="right">
                    <Typography
                      component="span"
                      variant="body2"
                      sx={{
                        color:
                          row.attentionCount > 0
                            ? "var(--mui-palette-Alert-warningColor)"
                            : "text.secondary",
                      }}
                      aria-label={t("matrix.attentionCount", { count: row.attentionCount })}
                    >
                      {format.number(row.attentionCount)}
                    </Typography>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
      <Stack sx={{ display: { xs: "flex", sm: "none" }, gap: 1, px: 1.5, pb: 1.5 }}>
        <FormControlLabel
          sx={{ m: 0, "& .MuiFormControlLabel-label": { typography: "body2" } }}
          control={
            <Checkbox size="small" checked={gaps} onChange={(e) => setGaps(e.target.checked)} />
          }
          label={t("matrix.gapsOnly")}
        />
        {data.regions.map((row) => {
          const selected = row.region.key === selectedRegionId;
          const domains = COVERAGE_MATRIX_DOMAINS.filter(
            (domain) => !gaps || row.domains[domain].status !== "operational",
          );
          return (
            <Box
              component="article"
              key={row.region.key}
              sx={{ borderTop: 1, borderColor: "divider" }}
            >
              <ButtonBase
                onClick={() => onSelect(row.region.key)}
                aria-pressed={selected}
                aria-description={t("matrix.selectRegion", { region: regionLabel(row.region) })}
                sx={{
                  width: "100%",
                  borderRadius: RADIUS.card,
                  textAlign: "left",
                  py: 1,
                  px: 0.5,
                  justifyContent: "space-between",
                  bgcolor: selected ? "action.selected" : "transparent",
                }}
              >
                <Stack sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <Typography component="span" variant="subtitle1">
                    {regionLabel(row.region)}
                  </Typography>
                  <Typography component="span" variant="caption" sx={{ color: "text.secondary" }}>
                    {row.region.key}
                  </Typography>
                </Stack>
                <ArrowForwardIcon fontSize="small" />
              </ButtonBase>
              <Stack direction="row" sx={{ gap: 1.5, flexWrap: "wrap", my: 1 }}>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {t("matrix.sourceTotal", { count: row.sourceCount })}
                </Typography>
                <Typography
                  variant="caption"
                  sx={{
                    color:
                      row.attentionCount > 0
                        ? "var(--mui-palette-Alert-warningColor)"
                        : "text.secondary",
                    fontWeight: 600,
                  }}
                >
                  {t("matrix.attentionTotal", { count: row.attentionCount })}
                </Typography>
              </Stack>
              <Typography
                component="div"
                variant="caption"
                sx={{ textAlign: "right", color: "text.secondary", pb: 0.5 }}
              >
                {domains.length ? t("matrix.checks") : t("matrix.noGaps")}
              </Typography>
              {domains.map((domain) => {
                const summary = row.domains[domain];
                const total =
                  summary.operational + summary.limited + summary.unavailable + summary.unknown;
                return (
                  <ButtonBase
                    key={domain}
                    onClick={() => onSelect(row.region.key, domain)}
                    aria-description={
                      regionLabel(row.region) +
                      " · " +
                      t("matrix.operationCount", { count: summary.operational, total })
                    }
                    sx={{
                      display: "grid",
                      gridTemplateColumns: "minmax(0,1fr) minmax(0,1.3fr) auto",
                      alignItems: "center",
                      width: "100%",
                      minHeight: 44,
                      gap: 0.75,
                      borderTop: 1,
                      borderColor: "divider",
                      textAlign: "left",
                      py: 0.75,
                      overflowWrap: "anywhere",
                      "&:hover": { bgcolor: "action.hover" },
                    }}
                  >
                    <Typography variant="body2" component="span" sx={{ fontWeight: 600 }}>
                      {t(`domain.${domain}`)}
                    </Typography>
                    <CoverageStatus status={summary.status} />
                    <Typography
                      variant="caption"
                      component="span"
                      sx={{ color: "text.secondary", fontVariantNumeric: "tabular-nums" }}
                    >
                      {format.number(summary.operational)} / {format.number(total)}
                    </Typography>
                  </ButtonBase>
                );
              })}
            </Box>
          );
        })}
      </Stack>
      {onPageChange && data.total > data.pagination.limit && (
        <AdminTablePagination
          count={data.total}
          page={Math.floor(data.pagination.offset / data.pagination.limit)}
          rowsPerPage={data.pagination.limit}
          rowsPerPageOptions={[data.pagination.limit]}
          onPageChange={(_event, page) => onPageChange(page * data.pagination.limit)}
          onRowsPerPageChange={() => undefined}
        />
      )}
      {data.unassignedSourceCount > 0 && (
        <Typography
          variant="caption"
          sx={{ color: "text.secondary", display: "block", px: 1.5, py: 1 }}
        >
          {t("matrix.unassigned", { count: data.unassignedSourceCount })}
        </Typography>
      )}
    </Paper>
  );
}
