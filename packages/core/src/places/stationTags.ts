import type { ConnectorStandard } from "../types/ev";

/** A vehicle connector, or a socket for the driver's own charging cable. */
export type StationSocket = ConnectorStandard | "cee" | "household";

export interface StationPlug {
  /** The OpenStreetMap tags it comes from, `socket:type2` and `socket:type2:output`. */
  tags: string[];
  socket: StationSocket;
  /** The station's own cable hangs there, where drivers usually bring theirs. */
  cable?: true;
  /** How many there are, when the tag says. */
  count?: number;
  /** The most power one of them gives. */
  powerKw?: number;
}

/** OpenStreetMap's `socket:*` names in the order they are listed: fast charging first. */
const SOCKETS: Readonly<Record<string, StationSocket>> = {
  type2_combo: "ccs2",
  ccs: "ccs2",
  tesla_supercharger_ccs: "ccs2",
  type1_combo: "ccs1",
  nacs: "nacs",
  tesla_supercharger: "nacs",
  tesla_destination: "nacs",
  tesla_standard: "nacs",
  gb_dc: "gbt_dc",
  chademo: "chademo",
  type2_cable: "type2",
  type2: "type2",
  type1_cable: "type1",
  type1: "type1",
  type3: "type3",
  type3a: "type3",
  type3c: "type3",
  gb_ac: "gbt_ac",
  cee_blue: "cee",
  cee_red_16a: "cee",
  cee_red_32a: "cee",
  schuko: "household",
  typee: "household",
  domestic: "household",
  bs1363: "household",
  sev1011_t13: "household",
  sev1011_t23: "household",
  as3112: "household",
  nema_5_15: "household",
  nema_5_20: "household",
};

/** The fuels a card names, in the order they are listed; petrol of a certain octane follows E10. */
const FUELS = {
  diesel: "diesel",
  GTL_diesel: "premiumDiesel",
  HGV_diesel: "truckDiesel",
  hvo100: "hvo100",
  HVO100: "hvo100",
  biodiesel: "biodiesel",
  petrol: "petrol",
  gasoline: "petrol",
  e5: "e5",
  e10: "e10",
  octane: "octane",
  e85: "e85",
  lpg: "lpg",
  cng: "cng",
  lng: "lng",
  LH2: "hydrogen",
  h35: "hydrogen350",
  h70: "hydrogen700",
  adblue: "adblue",
} as const;

export interface StationFuel {
  /** The OpenStreetMap tag it comes from, `fuel:octane_95`. */
  tag: string;
  fuel: (typeof FUELS)[keyof typeof FUELS];
  /** Set for `octane` alone. */
  octane?: number;
}

/** The highest power in a value such as `22 kW`, `3,7 kW`, `7-22 kW` or `300 kW;150 kW`. */
function highestKilowatts(value: string | undefined): number | undefined {
  const powers = (value ?? "").split(";").flatMap((part) => {
    const unit = /([km]?)(?:w|va)\b/i.exec(part)?.[1]?.toLowerCase();
    return (part.match(/\d+(?:[.,]\d+)?/g) ?? []).map((number) => {
      const power = Number(number.replace(",", "."));
      if (unit === "m") return power * 1000;
      // Without a unit it is in kilowatts, unless only watts make sense.
      return unit === "" || (unit === undefined && power >= 2000) ? power / 1000 : power;
    });
  });
  const highest = Math.max(0, ...powers);
  return highest > 0 ? highest : undefined;
}

/**
 * The plugs of a charging station, from its `socket:*` tags; unknown kinds are
 * left out. Names of the same plug usually describe the same ones, so they join
 * with the higher number and power.
 */
export function stationPlugs(tags: Readonly<Record<string, string>>): StationPlug[] {
  const plugs = new Map<string, StationPlug>();
  for (const [name, socket] of Object.entries(SOCKETS)) {
    const tag = `socket:${name}`;
    const outputTag = `${tag}:output`;
    const value = tags[tag]?.trim();
    const output = highestKilowatts(tags[outputTag]);
    // Some stations give the power of a plug alone.
    if (value ? value === "no" || value === "0" : !output) continue;

    const cable = name.endsWith("_cable");
    const key = `${socket}${cable}`;
    const same = plugs.get(key);
    const count = Math.max(/^\d+$/.test(value ?? "") ? Number(value) : 0, same?.count ?? 0);
    const powerKw = Math.max(output ?? 0, same?.powerKw ?? 0);
    plugs.set(key, {
      tags: [...(same?.tags ?? []), ...(value ? [tag] : []), ...(output ? [outputTag] : [])],
      socket,
      ...(cable ? { cable } : {}),
      ...(count ? { count } : {}),
      ...(powerKw ? { powerKw } : {}),
    });
  }
  return [...plugs.values()];
}

/** The most power a charging station gives when it is not known for each plug. */
export function stationPowerKw(tags: Readonly<Record<string, string>>): number | undefined {
  return highestKilowatts(tags["charging_station:output"]);
}

/** What a filling station sells, from its `fuel:*` tags; unknown kinds are left out. */
export function stationFuels(tags: Readonly<Record<string, string>>): StationFuel[] {
  const sold = (tag: string) => /^(?:yes|only|retail|customers)$/.test(tags[tag] ?? "");
  const fuels = Object.entries(FUELS).flatMap(([name, fuel]): StationFuel[] => {
    if (fuel !== "octane") return sold(`fuel:${name}`) ? [{ tag: `fuel:${name}`, fuel }] : [];
    return Object.keys(tags)
      .flatMap((tag) => {
        const octane = Number(/^fuel:octane_(\d+)$/.exec(tag)?.[1]);
        return octane && sold(tag) ? [{ tag, fuel, octane }] : [];
      })
      .sort((a, b) => a.octane - b.octane);
  });
  return fuels.filter(
    (one, index) =>
      fuels.findIndex((other) => other.fuel === one.fuel && other.octane === one.octane) === index,
  );
}
