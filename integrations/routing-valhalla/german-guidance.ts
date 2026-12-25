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

/** The maneuver with its German texts corrected. */
export function correctGermanGuidance<T extends GuidedManeuver>(maneuver: T): T {
  const toward = maneuver.sign?.exit_toward_elements?.[0]?.text;
  const correct = (text: string) =>
    text
      .replace(
        / über die Ausfahrt {2}(links|geradeaus|rechts) halten/,
        (_, side: string) => ` ${side} halten${toward ? ` Richtung ${toward}` : ""}`,
      )
      .replace(/(?<= nach )(?:Links|Rechts)(?= (?:abbiegen|einfädeln)\b)/g, (side) =>
        side.toLowerCase(),
      )
      .replace(/(?<=halten|abbiegen|machen)(?= um (?:auf|die Ausfahrt) )/g, ",");

  const ordinal = ORDINALS[(maneuver.roundabout_exit_count ?? 0) - 1];
  const speak = (text: string | undefined) => {
    if (text === undefined) return undefined;
    const spoken = correct(text).replace(/(?<= Dann, in [^,]+ Meter)(?=, )/g, "n");
    return ordinal
      ? spoken.replace(
          /^(Auf (?:(?! Dann\b).)+ fahren)(?= Dann\b|$)/,
          `$1 und die ${ordinal} Ausfahrt nehmen.`,
        )
      : spoken;
  };

  return {
    ...maneuver,
    instruction: correct(maneuver.instruction),
    verbal_transition_alert_instruction: speak(maneuver.verbal_transition_alert_instruction),
    verbal_pre_transition_instruction: speak(maneuver.verbal_pre_transition_instruction),
  };
}
