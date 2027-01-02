import Box from "@mui/material/Box";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import type { ConditionsPreview } from "@openmapx/core/api-contracts";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useMemo } from "react";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { InventoryTable } from "../shared/InventoryTable";
import { useClientPagination } from "../shared/tableHooks";
import { useReadable } from "./useReadable";

type Difference = ConditionsPreview["differences"][number];

const GIGABYTE = 1e9;
const SIZES = new Set([
  "databaseBytes",
  "reserveBytes",
  "databaseWritesPerDay",
  "deviceWritesPerDay",
  "downloadPerDay",
  "peakMemoryBytes",
  "maintenanceBytes",
  "peerEgressPerDay",
]);
/** What holds where a setting is not set, as far as every feed starts with the same. */
const STARTS_WITH: Readonly<Record<string, unknown>> = {
  role: "primary",
  paused: false,
  keepRaw: true,
};

/** `options.outputs` and `cadence.main` by what they are, and what for. */
function named({ part, setting = "" }: Difference): { name: string; endpoint: string } {
  if (part === "definition") return { name: setting || "definition", endpoint: "" };
  const [group, ...rest] = setting.split(".");
  return group === "cadence"
    ? { name: "cadence", endpoint: rest.join(".") }
    : { name: group === "options" ? rest.join(".") : setting, endpoint: "" };
}

/** Words one stored value exactly: nobody should have to guess what was rounded. */
function useStoredValue(release: ConditionsPreview["release"]) {
  const t = useTranslations("adminConditions");
  const locale = useLocale();
  const readable = useReadable();
  return useMemo(() => {
    const unit = (name: string) =>
      new Intl.NumberFormat(locale, {
        style: "unit",
        unit: name,
        unitDisplay: "short",
        maximumFractionDigits: 9,
      });
    const gigabytes = unit("gigabyte");
    const seconds = unit("second");
    return (difference: Difference, value: unknown): ReactNode => {
      const { part } = difference;
      const { name } = named(difference);
      if (part === "definition")
        return value !== null && typeof value === "object" && !Array.isArray(value) ? (
          <Box
            component="pre"
            tabIndex={0}
            sx={{ m: 0, maxHeight: 240, overflow: "auto", whiteSpace: "pre-wrap" }}
          >
            {JSON.stringify(value, null, 2)}
          </Box>
        ) : value === undefined ? (
          t("stored.nothing", { setting: name })
        ) : (
          readable(value)
        );
      const given = value === undefined ? STARTS_WITH[name] : value;
      if (given === undefined) return t("stored.nothing", { setting: name });
      if (typeof given === "number" && SIZES.has(name)) return gigabytes.format(given / GIGABYTE);
      if (typeof given === "number" && name === "cadence") return seconds.format(given);
      if (name === "area" && Array.isArray(given)) {
        const [west, south, east, north] = given.map(readable);
        return t("area", {
          west: west ?? "—",
          south: south ?? "—",
          east: east ?? "—",
          north: north ?? "—",
        });
      }
      if (name === "role") return t("role", { role: String(given) });
      if (name === "outputs" && Array.isArray(given))
        return (
          given
            .map((output) =>
              t("settings.output", { output: String(output), title: String(output) }),
            )
            .join(", ") || t("none")
        );
      if (name === "uses" && Array.isArray(given))
        return given
          .map((purpose) => t("settings.purpose", { purpose: String(purpose) }))
          .join(", ");
      if (part === "release" && typeof given === "string") {
        const known = [release?.from, release?.to].find((entry) => entry?.digest === given);
        return known
          ? t("release.named", {
              sequence: String(known.sequence),
              digest: given.slice(0, 12),
              publisher: known.publisher ?? t("release.thisImage"),
            })
          : given.slice(0, 12);
      }
      return readable(given);
    };
  }, [t, locale, readable, release]);
}

/**
 * What the configuration holds otherwise afterwards, as the service worked it
 * out: every value with the one before it, and nothing besides.
 */
export function StoredDifferences({ preview }: { preview: ConditionsPreview }) {
  const t = useTranslations("adminConditions");
  const words = useStoredValue(preview.release);
  const { paged, paginationProps } = useClientPagination(preview.differences);
  return (
    <>
      <InventoryTable
        label={t("stored.title")}
        columns={[t("stored.of"), t("stored.what"), t("stored.was"), t("stored.now")]}
      >
        {paged.map((difference) => {
          const { part, feed, setting = "" } = difference;
          return (
            <TableRow key={`${part}:${feed ?? ""}:${setting}`} role="row">
              <TableCell role="cell" sx={{ overflowWrap: "anywhere" }}>
                {feed ?? t("stored.part", { part })}
              </TableCell>
              <TableCell role="cell" data-label={t("stored.what")}>
                <span>
                  {part === "definition" && setting
                    ? setting
                    : t("stored.setting", {
                        setting: named(difference).name,
                        endpoint: named(difference).endpoint,
                      })}
                </span>
              </TableCell>
              <TableCell role="cell" data-label={t("stored.was")}>
                <Box>{words(difference, difference.was)}</Box>
              </TableCell>
              <TableCell role="cell" data-label={t("stored.now")} align="right">
                <Box>{words(difference, difference.now)}</Box>
              </TableCell>
            </TableRow>
          );
        })}
      </InventoryTable>
      <AdminTablePagination {...paginationProps} />
    </>
  );
}
