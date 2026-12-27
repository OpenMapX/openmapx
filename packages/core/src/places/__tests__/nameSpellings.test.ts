import { describe, expect, it, vi } from "vitest";
import { anySpelling } from "../nameSpellings";
import {
  buildTextQuery,
  escapeOverpassRegex,
  OVERPASS_QUERY_MAX_LENGTH,
  searchByText,
} from "../overpass.service";

const finds = (typed: string, name: string) => new RegExp(anySpelling(typed), "i").test(name);

describe("anySpelling", () => {
  it.each([
    ["creperie", "La Crêperie"],
    ["Café", "Cafe Boca"],
    ["CAFÉ", "Le Café Noir"],
    ["zabka", "Żabka"],
    ["Lodz", "Hostel Łódź"],
    ["kadikoy", "Kadıköy İskelesi"],
    ["istanbul", "İstanbul Modern"],
    ["pho", "Phở 44"],
    ["strasse", "Kita Französische Straße"],
    ["Straße", "Strasse 12"],
    ["boeuf", "Le Bœuf sur le Toit"],
    ["Bœuf", "Le Boeuf"],
    ["l'as", "L’Assignat"],
    ["L’As", "L'As du Fallafel"],
    // An accent typed as a character of its own.
    ["Cafe\u0301", "Café"],
    ["flussstrasse", "Flußstraße"],
    ["sß", "sß"],
    // The composed letter of Hindi, which normalizing would take apart.
    ["\u0958िला", "\u0958िला"],
    ["Eis 🍦 Café", "Eis 🍦 Cafe"],
  ])("finds %s in %s", (typed, name) => {
    expect(finds(typed, name)).toBe(true);
  });

  it.each([
    ["cafe", "Kaffee"],
    ["bar", "Bier"],
    ["l'as", "Atlas"],
    ["й", "и"],
    ["が", "か"],
  ])("does not find %s in %s", (typed, name) => {
    expect(finds(typed, name)).toBe(false);
  });

  it("keeps the escapes of the characters around the letters", () => {
    expect(anySpelling(escapeOverpassRegex('b.(x) "'))).toBe(String.raw`b\\.\\(x\\) \"`);
  });

  describe("in a search for places", () => {
    const area = { south: 52.123456, west: 13.123456, north: 52.234567, east: 13.234567 };

    it("leaves room for a name of 200 characters", () => {
      const name = "Deutsche Gesellschaft für Internationale Zusammenarbeit "
        .repeat(4)
        .slice(0, 200);
      const query = buildTextQuery(name, area);
      expect(query.length).toBeLessThan(OVERPASS_QUERY_MAX_LENGTH);
      expect(query).toContain(anySpelling(name.trim()));
    });

    it.each(["a".repeat(110), "Açaí do João ".repeat(15).trim()])(
      "looks a name up as typed when its spellings take too much room: %s",
      async (name) => {
        const dispatch = vi.fn(async (_query: string) => ({ elements: [] }));
        await searchByText(name, area, undefined, dispatch as never);
        expect(dispatch.mock.calls[0]?.[0]).toContain(`["name"~"${name}",i]`);
      },
    );

    it("still refuses a name that is too long as typed", async () => {
      const dispatch = vi.fn();
      await expect(searchByText("a".repeat(3_000), area, undefined, dispatch)).rejects.toThrow(
        "too complex",
      );
      expect(dispatch).not.toHaveBeenCalled();
    });
  });
});
