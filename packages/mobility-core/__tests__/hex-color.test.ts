import { describe, expect, it } from "vitest";
import { cssHexColor, hexColorDigits } from "../src/hex-color";

describe("supplied colours", () => {
  it.each([
    ["0055AA", "0055AA"],
    ["#0055aa", "0055aa"],
    [" #1A73E8 ", "1A73E8"],
    ["#fa0", "ffaa00"],
  ])("reads %s", (value, digits) => {
    expect(hexColorDigits(value)).toBe(digits);
    expect(cssHexColor(value)).toBe(`#${digits}`);
  });

  it.each([
    "",
    "#",
    "red",
    "##0055aa",
    "0055aa22",
    "0055aa;background:url(https://example.org/)",
    "url(https://example.org/)",
    null,
    undefined,
    85,
  ])("refuses %j", (value) => {
    expect(hexColorDigits(value)).toBeUndefined();
    expect(cssHexColor(value)).toBeUndefined();
  });
});
