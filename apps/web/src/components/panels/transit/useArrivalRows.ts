import type { Departure } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { useMemo } from "react";

/** An arrivals board's rows, whose headsign names the origin: say so in words. */
export function useArrivalRows<Row extends Departure>(arrivals: Row[] | undefined) {
  const t = useTranslations("transit");
  return useMemo(
    () =>
      arrivals?.map((row) =>
        row.headsign ? { ...row, headsign: t("fromOrigin", { origin: row.headsign }) } : row,
      ),
    [arrivals, t],
  );
}
