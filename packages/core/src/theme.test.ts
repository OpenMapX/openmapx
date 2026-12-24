import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  readableTextOn,
  THEME_COLOR_ROLES,
  THEME_COLORS,
  THEME_CROWDING_COLORS,
  THEME_SEVERITY_COLORS,
} from "./theme";

/** The WCAG 2.2 minimum for text of normal size. */
const AA = 4.5;

describe.each(["light", "dark"] as const)("the %s colours are readable", (scheme) => {
  const colors = THEME_COLORS[scheme];
  const surfaces = [colors.surface, colors.background];

  const pairs: [name: string, text: string, background: string][] = [
    ...surfaces.flatMap((surface): [string, string, string][] => [
      [`text on ${surface}`, colors.text, surface],
      [`secondary text on ${surface}`, colors.textSecondary, surface],
    ]),
    ...Object.entries(THEME_COLOR_ROLES[scheme]).flatMap(([name, role]) => [
      ...surfaces.map((surface): [string, string, string] => [
        `${name} on ${surface}`,
        role.main,
        surface,
      ]),
      [`text on ${name}`, role.onMain, role.main] as [string, string, string],
      [`text on soft ${name}`, role.onSoft, role.soft] as [string, string, string],
    ]),
    ...Object.entries(THEME_SEVERITY_COLORS[scheme]).flatMap(([name, severity]) => [
      [`${name} severity on its tag`, severity.text, severity.soft] as [string, string, string],
      [`${name} severity on a surface`, severity.text, colors.surface] as [string, string, string],
    ]),
    ...Object.entries(THEME_CROWDING_COLORS[scheme]).flatMap(([name, color]) =>
      surfaces.map((surface): [string, string, string] => [
        `${name} crowding on ${surface}`,
        color,
        surface,
      ]),
    ),
  ];

  it.each(pairs)("%s", (_name, text, background) => {
    expect(contrastRatio(text, background)).toBeGreaterThanOrEqual(AA);
  });
});

describe("readableTextOn", () => {
  it.each([
    ["#eab308", "#000000"],
    ["#7f1d1d", "#ffffff"],
    ["#fff", "#000000"],
    ["003366", "#ffffff"],
    ["not a colour", "#000000"],
  ])("puts readable text on %s", (color, text) => {
    expect(readableTextOn(color)).toBe(text);
  });
});
