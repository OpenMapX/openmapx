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

interface SocketSpec {
  readonly tag: string;
  readonly outputTag: string;
  readonly socket: StationSocket;
  readonly cable: boolean;
  readonly key: string;
}

const SOCKET_SPECS: readonly SocketSpec[] = Object.entries(SOCKETS).map(([name, socket]) => {
  const tag = `socket:${name}`;
  const cable = name.endsWith("_cable");
  return {
    tag,
    outputTag: `${tag}:output`,
    socket,
    cable,
    key: `${socket}${cable}`,
  };
});

const UNIT_RE = /([km]?)(?:w|va)\b/i;
const NUMBER_RE = /\d+(?:[.,]\d+)?/g;
const DIGITS_ONLY_RE = /^\d+$/;

function partMaxKw(part: string): number {
  const unit = UNIT_RE.exec(part)?.[1]?.toLowerCase();
  let max = 0;
  NUMBER_RE.lastIndex = 0;
  let match: RegExpExecArray | null = NUMBER_RE.exec(part);
  while (match !== null) {
    const raw = match[0];
    const power = Number(raw.includes(",") ? raw.replace(",", ".") : raw);
    const kw =
      unit === "m"
        ? power * 1000
        : unit === "" || (unit === undefined && power >= 2000)
          ? power / 1000
          : power;
    if (kw > max) max = kw;
    match = NUMBER_RE.exec(part);
  }
  return max;
}

/** The highest power in a value such as `22 kW`, `3,7 kW`, `7-22 kW` or `300 kW;150 kW`. */
function highestKilowatts(value: string | undefined): number | undefined {
  if (!value) return undefined;
  let highest = 0;
  if (!value.includes(";")) {
    highest = partMaxKw(value);
  } else {
    let start = 0;
    while (start <= value.length) {
      const sep = value.indexOf(";", start);
      const part = sep < 0 ? value.slice(start) : value.slice(start, sep);
      const kw = partMaxKw(part);
      if (kw > highest) highest = kw;
      if (sep < 0) break;
      start = sep + 1;
    }
  }
  return highest > 0 ? highest : undefined;
}

/**
 * The plugs of a charging station, from its `socket:*` tags; unknown kinds are
 * left out. Names of the same plug usually describe the same ones, so they join
 * with the higher number and power.
 */
export function stationPlugs(tags: Readonly<Record<string, string>>): StationPlug[] {
  let plugs: Map<string, StationPlug> | undefined;
  for (const spec of SOCKET_SPECS) {
    const rawValue = tags[spec.tag];
    const rawOutput = tags[spec.outputTag];
    if (rawValue === undefined && rawOutput === undefined) continue;
    const value = rawValue?.trim();
    const output = highestKilowatts(rawOutput);
    // Some stations give the power of a plug alone.
    if (value ? value === "no" || value === "0" : !output) continue;

    plugs ??= new Map<string, StationPlug>();
    const same = plugs.get(spec.key);
    const parsedCount = value && DIGITS_ONLY_RE.test(value) ? Number(value) : 0;
    const count = Math.max(parsedCount, same?.count ?? 0);
    const powerKw = Math.max(output ?? 0, same?.powerKw ?? 0);
    const plugTags = same ? same.tags.slice() : [];
    if (value) plugTags.push(spec.tag);
    if (output) plugTags.push(spec.outputTag);
    const plug: StationPlug = { tags: plugTags, socket: spec.socket };
    if (spec.cable) plug.cable = true;
    if (count) plug.count = count;
    if (powerKw) plug.powerKw = powerKw;
    plugs.set(spec.key, plug);
  }
  return plugs ? [...plugs.values()] : [];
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
