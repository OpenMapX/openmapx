"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { EvChargeStop, EvDirectionsResult } from "@openmapx/core";
import { formatDecimal, formatDuration, useDataSources } from "@openmapx/core";
import { formatMoney } from "@openmapx/integration-framework/strings";
import {
  contributorsForRecordFields,
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useId } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { EV_CHARGING_SOURCE_ID, openChargerPlace } from "@/lib/openChargerPlace";

export function EvPlanCard({
  result,
  actions,
  onRetryWithoutNetworkRestriction,
}: {
  result: EvDirectionsResult;
  /** Shown under the totals; a plan that ends before the destination has none. */
  actions?: ReactNode;
  /** Re-requests the plan with `exclusiveNetworks: false` — the "no-allowed-network" recovery action. */
  onRetryWithoutNetworkRestriction?: () => void;
}) {
  const t = useTranslations("directions.ev");
  const locale = useLocale();
  // Looked up once for the whole card so every stop opens the place card with
  // the same category the data-source layer applies.
  const { data: dataSourcesData } = useDataSources();
  const evSourceMeta = dataSourcesData?.sources?.find((s) => s.id === EV_CHARGING_SOURCE_ID);

  // A plan that found no charger data, or whose charger sources did not
  // answer, is unreachable for that reason alone; say so.
  const hasNoChargers = result.warnings.some((w) => w.kind === "no-charger-data");
  const hasSourcesDown = result.warnings.some((w) => w.kind === "charger-sources-unavailable");
  const isUnreachable = result.warnings.some((w) => w.kind === "unreachable");
  const hasUnreachable = !hasNoChargers && !hasSourcesDown && isUnreachable;
  const hasPartialChargers = result.warnings.some((w) => w.kind === "partial-charger-data");
  const hasNoAllowedNetwork = result.warnings.some((w) => w.kind === "no-allowed-network");
  const hasTightMargin = result.warnings.some((w) => w.kind === "tight-margin");
  // Where more charge would help: before the start, or at a last stop that leaves the battery room.
  const lastStop = result.stops.at(-1);
  const moreCharge = !lastStop
    ? t("chargeBeforeLeaving")
    : lastStop.departSocPct < 100
      ? t("chargeLongerAt", { stop: lastStop.station.name })
      : "";
  const hasStraightLineDistances = result.warnings.some(
    (w) => w.kind === "straight-line-distances",
  );

  const totalSeconds = result.totals.driveSeconds + result.totals.chargeSeconds;
  const estimatedCost = result.totals.estimatedCost;
  const costFmt = estimatedCost
    ? new Intl.NumberFormat(locale, {
        style: "currency",
        currency: estimatedCost.currency,
      }).format(estimatedCost.amount)
    : null;
  const otherCurrenciesFmt = estimatedCost?.otherCurrencies?.map(({ currency, amount }) =>
    new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount),
  );

  return (
    <Box>
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 2, px: 2, py: 1.5 }}>
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
            {t("totalDrive")}
          </Typography>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {formatDuration(result.totals.driveSeconds, locale)}
          </Typography>
        </Box>
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
            {t("totalCharge")}
          </Typography>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {formatDuration(result.totals.chargeSeconds, locale)}
          </Typography>
        </Box>
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
            {t("totalTime")}
          </Typography>
          <Typography variant="body2" sx={{ fontWeight: 600, color: BRAND }}>
            {formatDuration(totalSeconds, locale)}
          </Typography>
        </Box>
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
            {t("totalEnergy")}
          </Typography>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {`${formatDecimal(result.totals.energyKwh, 1, locale)} kWh`}
          </Typography>
        </Box>
        {estimatedCost && costFmt && (
          <Tooltip
            title={t("tripCostBreakdown", {
              homeKwh: formatDecimal(estimatedCost.homeKwh, 1, locale),
              publicKwh: formatDecimal(estimatedCost.publicKwh, 1, locale),
            })}
            arrow
          >
            <Box>
              <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
                {t("tripCost")}
              </Typography>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {costFmt}
                {otherCurrenciesFmt?.length ? ` + ${otherCurrenciesFmt.join(" + ")}` : ""}
              </Typography>
            </Box>
          </Tooltip>
        )}
      </Box>

      <AttributionStrip
        attributions={
          result.totals.fieldContributors !== undefined || result.totals.contributors !== undefined
            ? contributorsForRecordFields(result.totals, [
                "driveSeconds",
                "chargeSeconds",
                "energyKwh",
                ...(estimatedCost && costFmt ? ["estimatedCost"] : []),
              ])
            : contributorsForRecords(
                result.routes.map((route) => ({
                  contributors: contributorsForRecordFields(route, [
                    "duration",
                    "distance",
                    "geometry",
                    ...(route.elevation?.length ? ["elevation"] : []),
                  ]),
                })),
              )
        }
        variant="plain"
      />
      {actions}
      <Divider />

      {hasNoChargers && (
        <Alert severity="warning" sx={{ mx: 2, my: 1.5 }}>
          {t(result.stops.length > 0 ? "noChargersAhead" : "noChargers")}
        </Alert>
      )}

      {hasSourcesDown && (
        <Alert severity="warning" sx={{ mx: 2, my: 1.5 }}>
          {t(
            result.stops.length > 0
              ? "chargerSourcesUnavailableAhead"
              : "chargerSourcesUnavailable",
          )}
        </Alert>
      )}

      {hasUnreachable && (
        <Alert severity="warning" sx={{ mx: 2, my: 1.5 }}>
          {t("unreachable")}
        </Alert>
      )}

      {hasPartialChargers && !hasNoChargers && !hasSourcesDown && (
        <Alert severity="info" sx={{ mx: 2, my: 1.5 }}>
          {t("partialChargers")}
        </Alert>
      )}

      {hasStraightLineDistances && (
        <Alert severity="info" sx={{ mx: 2, my: 1.5 }}>
          {t("straightLineDistances")}
        </Alert>
      )}

      {hasNoAllowedNetwork && (
        <Alert
          severity="warning"
          sx={{ mx: 2, my: 1.5 }}
          action={
            onRetryWithoutNetworkRestriction ? (
              <Button color="inherit" size="small" onClick={onRetryWithoutNetworkRestriction}>
                {t("routeWithoutRestriction")}
              </Button>
            ) : undefined
          }
        >
          {t("noAllowedNetwork")}
        </Alert>
      )}

      {hasTightMargin && !isUnreachable && !hasNoAllowedNetwork && (
        <Alert severity="warning" sx={{ mx: 2, my: 1.5 }}>
          {t("tightMargin")} {moreCharge}
        </Alert>
      )}

      {result.stops.length > 0 && (
        <Box sx={{ px: 2, py: 1 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
            {t("stopsHeading")}
          </Typography>
          {result.stops.map((stop, i) => (
            <EvPlanStopRow key={stop.station.id} stop={stop} index={i} sourceMeta={evSourceMeta} />
          ))}
        </Box>
      )}
    </Box>
  );
}

function EvPlanStopRow({
  stop,
  index,
  sourceMeta,
}: {
  stop: EvChargeStop;
  index: number;
  sourceMeta?: { placeCategory?: string; placeCategoryRaw?: string };
}) {
  const t = useTranslations("directions.ev");
  const locale = useLocale();
  const notesId = useId();
  const connectorLabel = t(`connector.${stop.connector}`);
  const costFmt = stop.estimatedCost
    ? new Intl.NumberFormat(locale, {
        style: "currency",
        currency: stop.estimatedCost.currency,
      }).format(stop.estimatedCost.amount)
    : null;
  // The tariff's own digits (0.389/kWh) are kept; the locale places symbol and separator.
  const tariffFmt = stop.tariffPrice
    ? t("tariffPrice", {
        price: formatMoney(stop.tariffPrice.amount, stop.tariffPrice.currency, locale),
        unit: stop.tariffPrice.unit,
      })
    : null;
  // A member or roaming rate is what holders of that contract pay, not the price at the charger.
  const contractFmt = tariffFmt && stop.contractTariff ? t("contractTariff") : null;
  const { time } = useDateTimeFormat();
  const availabilityTime = stop.availability?.updatedAt
    ? new Date(stop.availability.updatedAt)
    : null;
  const availabilityAsOf =
    availabilityTime && !Number.isNaN(availabilityTime.getTime()) ? time(availabilityTime) : null;
  const attributions =
    stop.fieldContributors === undefined
      ? snapshotContributors(stop.contributors ?? stop.attributions)
      : contributorsForRecordFields(stop, [
          "station.name",
          "connector",
          "powerKw",
          "chargeSeconds",
          "arriveSocPct",
          "departSocPct",
          ...(stop.operator || stop.isPreferredNetwork ? ["operator"] : []),
          ...(stop.customersOnly ? ["customersOnly"] : []),
          ...(stop.availability ? ["availability"] : []),
          ...(tariffFmt ? ["tariffPrice"] : []),
          ...(costFmt ? ["estimatedCost"] : []),
        ]);

  return (
    <Box sx={{ py: 1, borderTop: index > 0 ? "1px solid" : "none", borderColor: "divider" }}>
      <ButtonBase
        onClick={() =>
          openChargerPlace(stop.station, {
            placeCategory: sourceMeta?.placeCategory,
            placeCategoryRaw: sourceMeta?.placeCategoryRaw,
          })
        }
        aria-label={stop.station.name}
        aria-describedby={notesId}
        sx={{
          display: "block",
          width: "100%",
          textAlign: "left",
          borderRadius: RADIUS.field,
          px: 0.5,
          py: 0.25,
          "&:hover": { bgcolor: "var(--omx-chip-hover)" },
        }}
      >
        <Box
          sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 1 }}
        >
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
            <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>
              {stop.station.name}
            </Typography>
            {stop.isPreferredNetwork && <Chip label={t("onYourNetwork")} size="small" />}
          </Box>
          <Typography variant="body2" sx={{ fontWeight: 600, color: BRAND, flexShrink: 0 }}>
            {`${new Intl.NumberFormat(locale).format(stop.powerKw)} kW`}
          </Typography>
        </Box>
        {stop.operator && (
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {stop.operator}
          </Typography>
        )}
        <Box id={notesId}>
          {stop.customersOnly && (
            <Typography variant="caption" sx={{ color: "warning.main", display: "block" }}>
              {t("customersOnly")}
            </Typography>
          )}
        </Box>
        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, mt: 0.5 }}>
          <Chip label={connectorLabel} size="small" variant="outlined" />
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("stopArriveDepart", {
              arrive: Math.round(stop.arriveSocPct),
              depart: Math.round(stop.departSocPct),
            })}
          </Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {formatDuration(stop.chargeSeconds, locale)}
          </Typography>
          {stop.availability && (
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {availabilityAsOf
                ? t("availabilityAsOf", {
                    available: stop.availability.available,
                    total: stop.availability.total,
                    time: availabilityAsOf,
                  })
                : t("availability", {
                    available: stop.availability.available,
                    total: stop.availability.total,
                  })}
            </Typography>
          )}
        </Box>
        {(costFmt || tariffFmt) && (
          <Typography
            variant="caption"
            sx={{ color: "text.secondary", display: "block", mt: 0.25 }}
          >
            {[costFmt, tariffFmt, contractFmt].filter(Boolean).join(", ")}
          </Typography>
        )}
      </ButtonBase>
      {attributions.length > 0 && (
        <Box sx={{ mt: 0.25 }}>
          <AttributionStrip attributions={attributions} variant="inline" />
        </Box>
      )}
    </Box>
  );
}
