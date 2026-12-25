import type { StationFuel, StationPlug } from "@openmapx/core";
import { useTranslations } from "next-intl";

/** The fields of a place its plugs are read from, for their credit. */
export function plugFields(plugs: readonly StationPlug[]): string[] {
  return plugs.flatMap((plug) => plug.tags.map((tag) => `osmTags.${tag}`));
}

/** The words for what a charging or filling station offers. */
export function useStationText() {
  const t = useTranslations("station");
  const tEv = useTranslations("directions.ev");

  const socketName = (socket: StationPlug["socket"]): string =>
    socket === "cee" || socket === "household" ? t(socket) : tEv(`connector.${socket}`);

  return {
    plugName: ({ socket, cable }: StationPlug): string =>
      cable ? t("withCable", { plug: socketName(socket) }) : socketName(socket),
    /** `4 connectors, 300 kW`, or as much of it as is known. */
    plugDetail: ({ count, powerKw }: StationPlug): string =>
      [
        ...(count ? [t("connectors", { count })] : []),
        ...(powerKw ? [t("power", { power: powerKw })] : []),
      ].join(", "),
    powerUpTo: (powerKw: number): string => t("powerUpTo", { power: powerKw }),
    /** `CCS2 (300 kW), Type 2 (22 kW)`: each connector once, with the most power it gives. */
    plugsSummary: (plugs: readonly StationPlug[]): string => {
      const power = new Map<StationPlug["socket"], number>();
      for (const { socket, powerKw = 0 } of plugs) {
        power.set(socket, Math.max(powerKw, power.get(socket) ?? 0));
      }
      return [...power]
        .map(([socket, powerKw]) =>
          powerKw
            ? t("plugPower", { plug: socketName(socket), power: powerKw })
            : socketName(socket),
        )
        .join(", ");
    },
    fuelName: ({ fuel, octane }: StationFuel): string =>
      t(`fuel.${fuel}`, octane ? { octane } : undefined),
  };
}
