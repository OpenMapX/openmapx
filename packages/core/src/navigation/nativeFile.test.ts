import { describe, expect, it } from "vitest";
import { savedFileName } from "./nativeFile";

describe("savedFileName", () => {
  it.each([
    ["Aachen – Kölner Dom.ics", "Aachen – Kölner Dom.ics"],
    ["../../etc/passwd", "_.._etc_passwd"],
    ["C:\\temp\\a.txt", "C__temp_a.txt"],
    ["..", "openmapx"],
    [" . trip plan.gpx . ", "trip plan.gpx"],
    ["", "openmapx"],
    [".gpx", "gpx"],
    ["a\u0000b\nc.gpx", "abc.gpx"],
    ["invoice\u202Efdp.exe", "invoicefdp.exe"],
    ["lone \ud800surrogate.json", "lone surrogate.json"],
  ])("turns %j into %j", (name, expected) => {
    expect(savedFileName(name)).toBe(expected);
    expect(savedFileName(expected)).toBe(expected);
  });

  it("shortens a long name to what a file system takes and keeps its extension", () => {
    const name = savedFileName(`${"ß😀".repeat(200)}.gpx`);
    expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(200);
    expect(name).toMatch(/^(ß😀)+ß?\.gpx$/);
  });
});
