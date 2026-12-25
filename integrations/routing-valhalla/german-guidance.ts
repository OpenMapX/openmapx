/**
 * Corrections to Valhalla's German directions.
 *
 * Its German phrases (locales/de-DE.json, release 3.9) differ from the English
 * ones in two places a driver would notice. "Keep left to stay on A 1 toward
 * Lübeck" becomes "Auf A 1 über die Ausfahrt  links halten": an exit nobody is
 * to take, with a gap for its number. And the spoken "Enter Kreisel and take
 * the 3rd exit" leaves the exit out. The rest is grammar.
 */

/** The fields of a Valhalla maneuver this reads and rewrites. */
interface GuidedManeuver {
  instruction: string;
  verbal_transition_alert_instruction?: string;
  verbal_pre_transition_instruction?: string;
  roundabout_exit_count?: number;
  sign?: { exit_toward_elements?: { text: string }[] };
}

const ORDINALS = [
  "erste",
  "zweite",
  "dritte",
  "vierte",
  "fünfte",
  "sechste",
  "siebte",
  "achte",
  "neunte",
  "zehnte",
];

function correct(text: string, maneuver: GuidedManeuver): string {
  const toward = maneuver.sign?.exit_toward_elements?.[0]?.text;
  return text
    .replace(
      / über die Ausfahrt {2}(links|geradeaus|rechts) halten/,
      (_, side: string) => ` ${side} halten${toward ? ` Richtung ${toward}` : ""}`,
    )
    .replace(/(?<= nach )(?:Links|Rechts)(?= (?:abbiegen|einfädeln)\b)/g, (side) =>
      side.toLowerCase(),
    )
    .replace(/(?<=halten|abbiegen|machen)(?= um (?:auf|die Ausfahrt) )/g, ",");
}

function correctSpoken(text: string, maneuver: GuidedManeuver): string {
  const spoken = correct(text, maneuver).replace(/(?<= Dann, in [^,]+ Meter)(?=, )/, "n");
  const exit = ORDINALS[(maneuver.roundabout_exit_count ?? 0) - 1];
  return exit
    ? spoken.replace(/^(Auf .+ fahren)(?= Dann\b|$)/, `$1 und die ${exit} Ausfahrt nehmen.`)
    : spoken;
}

/** The maneuvers of a leg with their German texts corrected. */
export function correctGermanGuidance<T extends GuidedManeuver>(maneuvers: readonly T[]): T[] {
  return maneuvers.map((maneuver, i) => {
    const alert = maneuver.verbal_transition_alert_instruction;
    const spoken = maneuver.verbal_pre_transition_instruction;
    const next = maneuvers[i + 1];
    const nextAlert = next?.verbal_transition_alert_instruction;
    return {
      ...maneuver,
      instruction: correct(maneuver.instruction, maneuver),
      verbal_transition_alert_instruction: alert && correctSpoken(alert, maneuver),
      // Two maneuvers close together are spoken as one: "… Dann …" and the next one's alert.
      verbal_pre_transition_instruction:
        next && nextAlert && spoken?.endsWith(` ${nextAlert}`)
          ? correctSpoken(spoken.slice(0, -nextAlert.length), maneuver) +
            correctSpoken(nextAlert, next)
          : spoken && correctSpoken(spoken, maneuver),
    };
  });
}
