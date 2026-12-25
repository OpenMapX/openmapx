import { nth } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import { correctGermanGuidance } from "./german-guidance.js";
import { transformTrip } from "./provider.js";

type Maneuver = Parameters<typeof correctGermanGuidance>[0][number];

/** One maneuver with texts as Valhalla 3.9.3 answers them, corrected. */
const guided = (instruction: string, pre = instruction, fields: Partial<Maneuver> = {}) =>
  nth(
    correctGermanGuidance([{ instruction, verbal_pre_transition_instruction: pre, ...fields }]),
    0,
  );

describe("correctGermanGuidance", () => {
  it("does not send a driver who stays on the road to an exit", () => {
    expect(
      guided(
        "Auf A 1/E 22 über die Ausfahrt  links halten.",
        "Auf A 1, E 22 über die Ausfahrt  links halten. Dann Rechts halten auf A 255.",
        { sign: { exit_toward_elements: [{ text: "Lübeck" }, { text: "Hamburg" }] } },
      ),
    ).toMatchObject({
      instruction: "Auf A 1/E 22 links halten Richtung Lübeck.",
      verbal_pre_transition_instruction:
        "Auf A 1, E 22 links halten Richtung Lübeck. Dann Rechts halten auf A 255.",
    });
    expect(guided("Auf B 2R über die Ausfahrt  rechts halten.").instruction).toBe(
      "Auf B 2R rechts halten.",
    );
  });

  it.each([
    "Auf A 57 über die Ausfahrt 22 rechts halten Richtung Köln.",
    "Auf A 10 Richtung Hamburg/Rostock über die Ausfahrt abfahren.",
  ])("keeps the exit to take in %j", (text) => {
    expect(guided(text).instruction).toBe(text);
  });

  it("speaks which exit of a named roundabout to take", () => {
    const roundabout = {
      roundabout_exit_count: 3,
      verbal_transition_alert_instruction: "Auf Rodenkirchener Straße fahren",
    };
    expect(
      guided(
        "Auf Rodenkirchener Straße fahren und die 3. Ausfahrt nehmen.",
        "Auf Rodenkirchener Straße fahren Dann, in 80 Meter, Links abbiegen.",
        roundabout,
      ),
    ).toMatchObject({
      instruction: "Auf Rodenkirchener Straße fahren und die 3. Ausfahrt nehmen.",
      verbal_transition_alert_instruction:
        "Auf Rodenkirchener Straße fahren und die dritte Ausfahrt nehmen.",
      verbal_pre_transition_instruction:
        "Auf Rodenkirchener Straße fahren und die dritte Ausfahrt nehmen. Dann, in 80 Metern, Links abbiegen.",
    });
    const toward =
      "Auf Am Verteilerkreis fahren und die vierte Ausfahrt in Richtung A 555, Bonn nehmen.";
    expect(
      guided(toward, toward, { roundabout_exit_count: 4 }).verbal_pre_transition_instruction,
    ).toBe(toward);
  });

  it("names the exit when two maneuvers are spoken together", () => {
    const [turn] = correctGermanGuidance([
      {
        instruction: "Links abbiegen.",
        verbal_pre_transition_instruction:
          "Links abbiegen. Dann, in 90 Meter, Auf Rodenkirchener Straße fahren",
      },
      {
        instruction: "Auf Rodenkirchener Straße fahren und die 3. Ausfahrt nehmen.",
        verbal_transition_alert_instruction: "Auf Rodenkirchener Straße fahren",
        roundabout_exit_count: 3,
      },
    ]);
    expect(turn?.verbal_pre_transition_instruction).toBe(
      "Links abbiegen. Dann, in 90 Metern, Auf Rodenkirchener Straße fahren und die dritte Ausfahrt nehmen.",
    );
  });

  it.each([
    ["In Richtung Zentrum nach Links abbiegen.", "In Richtung Zentrum nach links abbiegen."],
    ["Links abbiegen um auf B 3n zu bleiben.", "Links abbiegen, um auf B 3n zu bleiben."],
    [
      "Rechts halten um die Ausfahrt 20 auf A 24 Richtung Hamburg zu nehmen.",
      "Rechts halten, um die Ausfahrt 20 auf A 24 Richtung Hamburg zu nehmen.",
    ],
    ["Auf Trankgasse Richtung Osten fahren.", "Auf Trankgasse Richtung Osten fahren."],
  ])("writes %j as %j", (text, corrected) => {
    expect(guided(text)).toMatchObject({
      instruction: corrected,
      verbal_pre_transition_instruction: corrected,
    });
  });
});

it("corrects the directions of a trip in German", () => {
  const trip = (language: string) => ({
    language,
    summary: { length: 1, time: 60 },
    legs: [
      {
        shape: "",
        summary: { length: 1, time: 60 },
        maneuvers: [
          {
            type: 24,
            instruction: "Auf A 555 über die Ausfahrt  links halten.",
            length: 1,
            time: 60,
            begin_shape_index: 0,
            end_shape_index: 1,
          },
        ],
      },
    ],
  });
  expect(transformTrip(trip("de"), "driving").steps[0]?.instruction).toBe(
    "Auf A 555 links halten.",
  );
});
