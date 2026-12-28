import { describe, expect, it } from "vitest";
import type { Route, TravelMode } from "../../types/routing";
import { navOptionsForMode } from "../options";
import { processFix } from "../processFix";
import { freshNavTickState } from "../recording";
import { spokenInstructionFor } from "../spokenInstruction";
import type { FixInput } from "../types";

/** Metres east of the start as a position. */
const at = (x: number): [number, number] => [x / 111_320, 0];

/** `meters` east to a turn, and far on from there. */
function route(meters: number, instruction = "Walk east on Lindenstraße."): Route {
  const step = (text: string, type: string, from: number, to: number) => ({
    instruction: text,
    distance: to - from,
    duration: to - from,
    coordinates: [at(from), at(to)],
    maneuver: { type },
  });
  return {
    mode: "driving",
    distance: 5_000,
    duration: 5_000,
    geometry: [at(0), at(meters), at(5_000)],
    legs: [],
    steps: [step(instruction, "depart", 0, meters), step("Turn left.", "turn", meters, 5_000)],
  };
}

/** Follows `way` with a position a second and returns what comes of each. */
function follow(mode: TravelMode, way: Route) {
  let timestampMs = 0;
  let state = freshNavTickState();
  return (x: number, speed: number | null, extra: Partial<FixInput> = {}) => {
    const fix = { coords: at(x), accuracy: 5, speed, timestampMs, ...extra };
    const result = processFix(way, fix, state, navOptionsForMode(mode));
    state = result.nextState;
    timestampMs += 1_000;
    const { setOff, voiceCue } = result;
    const said = setOff ? ["0:start", voiceCue?.key] : [voiceCue?.key];
    return { said: said.filter(Boolean), atStart: result.progress?.atStart };
  };
}

describe("the first step of a route", () => {
  it.each<[TravelMode, number | null, boolean]>([
    ["walking", 0, true],
    ["walking", 1.4, true],
    ["driving", 0, true],
    ["driving", null, true],
    ["driving", 10, false],
    ["cycling", 5, false],
  ])("%s at %s m/s: said is %s, and never again", (mode, speed, said) => {
    const go = follow(mode, route(1_000));
    expect(go(2, speed)).toEqual({ said: said ? ["0:start"] : [], atStart: said });
    expect(go(2, 0)).toEqual({ said: [], atStart: said });
  });

  it("is over after a first position off the route or away from the start", () => {
    for (const [x, extra] of [
      [2, { coords: [0, 0.001] as [number, number] }],
      [60, {}],
    ] as const) {
      const go = follow("walking", route(1_000));
      expect(go(x, 0, extra).said).toEqual([]);
      expect(go(2, 0)).toEqual({ said: [], atStart: false });
    }
  });

  it("is not said aboard a ferry a kilometre beside its line, where no turn is either", () => {
    const way = route(20_000, "Take the ferry.");
    const [ferry] = way.steps;
    Object.assign(ferry as object, { ferry: true });
    Object.assign(way, { distance: 25_000, geometry: [at(0), at(20_000), at(25_000)] });
    Object.assign(way.steps[1] as object, { distance: 5_000 });
    const aboard = (x: number, meters: number) => {
      const coords: [number, number] = [at(x)[0], meters / 111_320];
      const fix = { coords, accuracy: 5, speed: 0, timestampMs: 0 };
      return processFix(way, fix, freshNavTickState(), navOptionsForMode("driving"));
    };
    expect(aboard(10_000, 1_000)).toMatchObject({
      offRoute: false,
      needsReroute: false,
      voiceCue: null,
      progress: {
        atStart: false,
        onFerry: true,
        strayed: { coords: [at(10_000)[0], 1_000 / 111_320] },
      },
    });
    expect(aboard(10_000, 1_000).setOff).toBeUndefined();
    expect(aboard(0, 0).setOff?.step.instruction).toBe("Take the ferry.");
  });

  it.each<[TravelMode, number]>([
    ["walking", 16],
    ["cycling", 34.5],
    ["driving", 72],
  ])("leaves a turn time to be said (%s, about %s m)", (mode, meters) => {
    expect(follow(mode, route(meters - 2))(0, 0)).toEqual({ said: ["1:near"], atStart: false });
    const start = { said: ["0:start", "1:near"], atStart: true };
    expect(follow(mode, route(meters + 2))(0, 0)).toEqual(start);
  });

  it("leaves a turn more time where the device reports no speed", () => {
    expect(follow("driving", route(100))(0, null).said).toEqual(["1:near"]);
    expect(follow("driving", route(100))(0, 0).said).toEqual(["0:start", "1:near"]);
    expect(follow("driving", route(120))(0, null).said).toEqual(["0:start", "1:near"]);
  });

  it("comes ahead of the notice that is due with it, once", () => {
    for (const [meters, notice] of [
      [160, []],
      [100, ["1:far"]],
    ] as const) {
      const go = follow("walking", route(meters));
      expect(go(0, 0).said).toEqual(["0:start", ...notice]);
      expect(go(1, 0).said).toEqual([]);
    }
  });

  it("is no turn to announce where it is the only step", () => {
    const way = route(100);
    way.steps.pop();
    const go = follow("walking", { ...way, distance: 100, geometry: [at(0), at(100)] });
    expect([0, 1, 50, 70].map((x) => go(x, 1.4).said)).toEqual([["0:start"], [], [], []]);
  });

  it("is said as it is written, without the turn that an engine adds for the voice", () => {
    const way = route(1_000);
    Object.assign(way.steps[0] as object, {
      verbalPre: "Walk east. Then, in 50 meters, Turn left.",
    });
    const fix = { coords: at(0), accuracy: 5, speed: 0, timestampMs: 0 };
    const { setOff } = processFix(way, fix, freshNavTickState(), navOptionsForMode("walking"));
    expect(setOff && spokenInstructionFor(setOff)).toBe("Walk east on Lindenstraße.");
  });

  it("is shown on foot for its first metres, at most half of it", () => {
    const shown = (meters: number, xs: number[]) => {
      const go = follow("walking", route(meters));
      return xs.map((x) => go(x, 1.4).atStart);
    };
    expect(shown(1_000, [0, 19, 21, 19])).toEqual([true, true, false, false]);
    expect(shown(30, [0, 14, 16])).toEqual([true, true, false]);

    // An estimate can pass the turn too.
    const go = follow("walking", route(24));
    expect([go(0, 1.4), go(30, 1.4, { coasted: true })].map(({ atStart }) => atStart)).toEqual([
      true,
      false,
    ]);
  });

  it("is shown in a vehicle until that first moves", () => {
    const go = follow("driving", route(1_000));
    expect([0, 0, 3, 0].map((speed) => go(1, speed).atStart)).toEqual([true, true, false, false]);
  });

  it.each<TravelMode>(["walking", "driving"])(
    "is over once the traveller moves off the route (%s)",
    (mode) => {
      const go = follow(mode, route(1_000));
      const aside = { coords: [0, 0.001] as [number, number] };
      const shown = [
        go(1, 0),
        go(1, 0, { coasted: true }),
        go(1, 0, aside),
        go(1, 3, aside),
        go(1, 0),
      ];
      expect(shown.map(({ atStart }) => atStart)).toEqual([true, true, true, false, false]);
    },
  );

  it("is neither said nor shown without words, as on a track", () => {
    expect(follow("walking", route(1_000, ""))(0, 0)).toEqual({ said: [], atStart: false });
  });
});
