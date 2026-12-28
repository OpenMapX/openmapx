import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messages } from "./config";
import { NavigationCueError as BarrelNavigationCueError } from "./index";
import { locales } from "./locale";
import {
  createNavigationCueFormatter,
  NAVIGATION_CUE_KEYS,
  type NavigationCueIntent,
  TRIP_MESSAGE_KEYS,
} from "./navigationCueFormatter";
import {
  NavigationCueError as RegistryNavigationCueError,
  formatNavigationCue as registryFormatNavigationCue,
} from "./navigationCues";
import { createTranslator, formatNavigationCue, NavigationCueError } from "./navigationCuesCompact";
import {
  NAVIGATION_CUE_MESSAGES_PATH,
  renderNavigationCueMessages,
} from "./scripts/generate-navigation-cue-messages";
import { createTranslator as createFullTranslator } from "./translator";

/** Every intent shape, used to assert parity with the registry formatter. */
const ALL_INTENTS: NavigationCueIntent[] = [
  {
    kind: "ground-maneuver",
    tier: "far",
    instruction: "Turn right onto Hauptstraße",
    distanceMeters: 400,
  },
  { kind: "ground-maneuver", tier: "near", instruction: "Turn right", distanceMeters: 120 },
  { kind: "ground-maneuver", tier: "now", instruction: "Turn right" },
  {
    kind: "ground-maneuver",
    tier: "near",
    instruction: "Turn right",
    distanceMeters: 120,
    reference: { kind: "traffic-light", ordinal: 3 },
  },
  {
    kind: "ground-maneuver",
    tier: "near",
    instruction: "Rechts abbiegen",
    distanceMeters: 120,
    reference: { kind: "landmark", category: "fuel", brand: "Aral" },
  },
  {
    kind: "ground-maneuver",
    tier: "near",
    instruction: "Keep left",
    distanceMeters: 120,
    reference: { kind: "landmark", category: "synagogue" },
  },
  { kind: "walk", action: "Turn left" },
  { kind: "walk", action: "Turn left", street: "Kaiserstraße" },
  { kind: "walk", action: "Take the elevator", level: 2 },
  { kind: "board", line: "S8", destination: "Wiesbaden" },
  { kind: "skipped", line: "S8", stop: "Hauptwache" },
  { kind: "board", line: "S8", destination: "Wiesbaden", platform: "3" },
  { kind: "alight", stop: "Hauptbahnhof" },
  { kind: "alight", stop: "Hauptbahnhof", next: true },
  { kind: "transfer", stop: "Hauptwache", line: "U6" },
  { kind: "stay", stop: "Hauptwache", line: "U6" },
  { kind: "stay", stop: "Thun", line: "IC8", checkSection: true },
  { kind: "platform-change", platform: "4" },
  { kind: "off-route" },
  { kind: "weak-gps" },
  { kind: "arrival" },
];

describe("generated cue catalogue", () => {
  it("matches the canonical catalogues", () => {
    expect(
      readFileSync(NAVIGATION_CUE_MESSAGES_PATH, "utf8"),
      "generated/navigation-cue-messages.json is stale; run pnpm -C packages/i18n exec tsx scripts/generate-navigation-cue-messages.ts",
    ).toBe(renderNavigationCueMessages());
  });

  it.each(locales)("lists only cue keys that exist as strings in %s", (locale) => {
    const navigation = messages[locale].navigation as Record<string, unknown>;
    for (const key of NAVIGATION_CUE_KEYS) {
      expect(typeof navigation[key], `navigation.${key} in ${locale}`).toBe("string");
    }
  });
});

describe("parity with the full translator", () => {
  it.each(locales)("words what a trip says in %s identically", (locale) => {
    const [compact, full] = [createTranslator, createFullTranslator].map((create) =>
      create(locale, "navigation"),
    );
    const keys = TRIP_MESSAGE_KEYS.flatMap((key) => {
      const message = (messages[locale].navigation as Record<string, unknown>)[key];
      return typeof message === "string"
        ? [key]
        : Object.keys(message ?? {}).map((k) => `${key}.${k}`);
    });
    expect(keys.length).toBeGreaterThan(TRIP_MESSAGE_KEYS.length);
    const values = { line: "S8", saving: "5 min", type: "Works", distance: "800 m", place: "Zoo" };
    for (const key of keys) expect(compact?.(key, values)).toBe(full?.(key, values));
  });
});

describe("parity with the registry formatter", () => {
  it.each(locales)("formats every intent in %s identically", (locale) => {
    for (const units of ["metric", "imperial"] as const) {
      for (const intent of ALL_INTENTS) {
        expect(formatNavigationCue(intent, locale, { units })).toBe(
          registryFormatNavigationCue(intent, locale, { units }),
        );
      }
    }
  });

  it("throws the same NavigationCueError class as the registry and the barrel", () => {
    expect(NavigationCueError).toBe(RegistryNavigationCueError);
    expect(NavigationCueError).toBe(BarrelNavigationCueError);
    const emptyInstruction: NavigationCueIntent = {
      kind: "ground-maneuver",
      tier: "now",
      instruction: "",
    };
    for (const format of [formatNavigationCue, registryFormatNavigationCue]) {
      expect(() => format(emptyInstruction, "en")).toThrow(NavigationCueError);
      expect(() => format({ kind: "self-destruct" } as never, "en")).toThrow(NavigationCueError);
    }
  });
});

describe("createNavigationCueFormatter fallback", () => {
  it("falls back to English when a locale lacks a key", () => {
    const formatter = createNavigationCueFormatter({ en: { arrived: "EN arrived" }, de: {} });
    expect(formatter.formatNavigationCue({ kind: "arrival" }, "de")).toBe("EN arrived");
  });

  it("prefers the locale's own message over English", () => {
    const formatter = createNavigationCueFormatter({
      en: { arrived: "EN arrived" },
      de: { arrived: "DE angekommen" },
    });
    expect(formatter.formatNavigationCue({ kind: "arrival" }, "de")).toBe("DE angekommen");
  });

  it("throws when neither the locale nor English has the key", () => {
    const formatter = createNavigationCueFormatter({ en: {}, de: {} });
    const format = () => formatter.formatNavigationCue({ kind: "arrival" }, "de");
    expect(format).toThrow(NavigationCueError);
    expect(format).toThrow(/^missing navigation message: arrived$/);
  });
});
