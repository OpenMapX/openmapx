import { type StationPlug, stationFuels } from "@openmapx/core";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

import { useStationText } from "./useStationText";

const text = () => renderHook(() => useStationText()).result.current;
const CCS: StationPlug = { tags: ["socket:type2_combo"], socket: "ccs2", count: 1, powerKw: 300 };

describe("useStationText", () => {
  it("names a plug and says as much as is known about it", () => {
    const station = text();
    expect(station.plugName(CCS)).toBe("CCS2");
    expect(station.plugDetail(CCS)).toBe("1 connector, 300 kW");
    expect(station.plugDetail({ tags: [], socket: "type2", count: 2 })).toBe("2 connectors");
    expect(station.plugDetail({ tags: [], socket: "type2" })).toBe("");
    expect(station.plugName({ tags: [], socket: "type2", cable: true })).toBe("Type 2 with cable");
    expect(station.plugName({ tags: [], socket: "household" })).toBe("Household socket");
  });

  it("sums up a station with each connector once and its highest power", () => {
    expect(
      text().plugsSummary([
        CCS,
        { tags: [], socket: "chademo" },
        { tags: [], socket: "type2", cable: true, powerKw: 43 },
        { tags: [], socket: "type2", powerKw: 3.7 },
      ]),
    ).toBe("CCS2 (300\u00a0kW), CHAdeMO, Type 2 (43\u00a0kW)");
  });

  it("names fuels", () => {
    const fuels = stationFuels({ "fuel:octane_95": "yes", "fuel:HGV_diesel": "yes" });
    expect(fuels.map(text().fuelName)).toEqual(["Truck diesel", "95\u00a0octane"]);
  });
});
