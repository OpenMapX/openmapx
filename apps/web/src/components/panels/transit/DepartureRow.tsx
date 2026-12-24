"use client";

import PlaceOutlinedIcon from "@mui/icons-material/PlaceOutlined";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Box from "@mui/material/Box";
import ButtonBase from "@mui/material/ButtonBase";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import type {
  AlertSeverity,
  Departure,
  MergedDeparture,
  TripRemark,
} from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { transitionFor } from "@/integration-api/runtime/theme";
import { departureRealtimeEvidence } from "@/lib/transit-data-status";
import type { TransitClockLocation } from "@/lib/transitTime";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { SEVERITY_CONFIG } from "./AlertCard";
import { DepartureTime } from "./DepartureTime";
import { OccupancyIndicator } from "./OccupancyIndicator";
import { PlatformBadge } from "./PlatformBadge";
import { REMARK_PRIORITY, RemarkChip } from "./RemarkChip";
import { RouteBadge } from "./RouteBadge";
import { TransitDataStatus } from "./TransitDataStatus";

interface DepartureRowProps {
  /** A place board's rows also say whether they leave from another of the place's stops. */
  departure: Departure & Pick<MergedDeparture, "atOtherStop">;
  showPlatform?: boolean;
  freshness?: Freshness;
  queryFailed?: boolean;
  now?: number;
  onClick?: (dep: Departure) => void;
  /** Show a warning indicator when the route has an active severe/critical alert. */
  alertSeverity?: AlertSeverity;
  /** Where the board is: its times read in that place's local clock. */
  location?: TransitClockLocation | null;
}

function topRemark(remarks: TripRemark[]): TripRemark | undefined {
  return [...remarks].sort((a, b) => REMARK_PRIORITY[b.type] - REMARK_PRIORITY[a.type])[0];
}

export function DepartureRow({
  departure,
  showPlatform = true,
  onClick,
  alertSeverity,
  freshness,
  queryFailed,
  now = Date.now(),
  location,
}: DepartureRowProps) {
  const t = useTranslations("transit");
  const isCanceled = departure.canceled === true;
  const hasRemarks = departure.remarks && departure.remarks.length > 0;
  // Only named when the place has differently named stops and this is not its main one.
  const otherStopName = departure.atOtherStop ? departure.stop?.name : undefined;

  const inner = (
    <>
      {/* Main row: destination left, time right */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            variant="body2"
            noWrap
            sx={{
              fontWeight: 500,
              textDecoration: isCanceled ? "line-through" : "none",
            }}
          >
            {departure.headsign}
          </Typography>
          <Box sx={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 0.5, mt: 0.25 }}>
            <RouteBadge
              shortName={departure.route.shortName}
              color={departure.route.color}
              textColor={departure.route.textColor}
              mode={departure.route.mode}
            />
            {showPlatform && departure.platform && (
              <PlatformBadge
                code={departure.platform}
                scheduledCode={departure.scheduledPlatform}
              />
            )}
            {otherStopName && (
              <Typography
                component="span"
                variant="caption"
                sx={{
                  color: "text.secondary",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 0.25,
                  minWidth: 0,
                }}
              >
                <PlaceOutlinedIcon aria-hidden fontSize="inline" sx={{ flexShrink: 0 }} />
                <Box component="span" sx={VISUALLY_HIDDEN}>
                  {t("rowStop")}:{" "}
                </Box>
                <Box
                  component="span"
                  sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {otherStopName}
                </Box>
              </Typography>
            )}
            {alertSeverity && (
              <Tooltip title={t("activeServiceAlert")} placement="top" arrow>
                <WarningAmberIcon
                  fontSize="inline"
                  sx={{ color: SEVERITY_CONFIG[alertSeverity]?.border ?? "warning.main" }}
                />
              </Tooltip>
            )}
          </Box>
        </Box>
        {departure.occupancy && <OccupancyIndicator level={departure.occupancy} size={16} />}
        <Box sx={{ textAlign: "right", flexShrink: 0 }}>
          <DepartureTime
            scheduledAt={departure.scheduledAt}
            expectedAt={departure.expectedAt}
            canceled={isCanceled}
            location={location}
            now={now}
          />
          {isCanceled && (
            <Typography
              variant="caption"
              sx={{
                color: "error.main",
                fontWeight: 600,
              }}
            >
              {t("canceled")}
            </Typography>
          )}
        </Box>
      </Box>

      <TransitDataStatus
        now={now}
        realtime={departureRealtimeEvidence(departure)}
        freshness={freshness}
        source={departure.provenance?.instance}
        queryFailed={queryFailed}
      />

      {/* Trip remarks — in list view show only the top warning/cancellation; in detail view show all */}
      {hasRemarks && departure.remarks && (
        <Box sx={{ mt: 0.5, display: "flex", flexDirection: "column", gap: 0.25 }}>
          {(onClick
            ? (() => {
                const top = topRemark(departure.remarks.filter((r) => r.type !== "info"));
                return top ? [top] : [];
              })()
            : departure.remarks
          ).map((remark, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static ordered remark list
            <RemarkChip key={i} remark={remark} inline />
          ))}
        </Box>
      )}
    </>
  );

  if (onClick) {
    return (
      <ButtonBase
        onClick={() => onClick(departure)}
        sx={{
          width: "100%",
          textAlign: "left",
          display: "block",
          py: 1,
          px: 1.5,
          borderBottom: "1px solid",
          borderColor: "divider",
          "&:hover": { bgcolor: "action.hover" },
          transition: transitionFor("background-color"),
        }}
      >
        {inner}
      </ButtonBase>
    );
  }

  return (
    <Box
      sx={{
        py: 1,
        px: 1.5,
        borderBottom: "1px solid",
        borderColor: "divider",
      }}
    >
      {inner}
    </Box>
  );
}
