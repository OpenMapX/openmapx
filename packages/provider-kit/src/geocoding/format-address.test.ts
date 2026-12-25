import { describe, expect, it } from "vitest";
import { formatAddress, formatResultLabel, formatStreetLine } from "./format-address.js";

// Guards the @fragaria/address-formatter integration (v7): country-aware
// templates put the house number before/after the street depending on
// country_code, and the formatter is consumed via a default-style import.
describe("formatAddress", () => {
  it("formats a German address with house number after the street", () => {
    const out = formatAddress({
      road: "Pontstraße",
      house_number: "156",
      postcode: "52062",
      city: "Aachen",
      country: "Germany",
      country_code: "de",
    });
    expect(out).toContain("Pontstraße 156");
    expect(out).toContain("52062 Aachen");
  });

  it("formats a US address with house number before the street", () => {
    const out = formatAddress({
      road: "Market St",
      house_number: "1",
      city: "San Francisco",
      state: "California",
      postcode: "94102",
      country: "United States of America",
      country_code: "us",
    });
    expect(out).toContain("1 Market St");
    expect(out).toContain("San Francisco");
    expect(out).toContain("94102");
  });

  it("returns an empty string for empty components", () => {
    expect(formatAddress({})).toBe("");
  });

  it("formats a numbered place address without losing its settlement", () => {
    expect(
      formatAddress(
        {
          place: "Little Hamlet",
          house_number: "7",
          postcode: "12345",
          city: "Town",
          country_code: "de",
        },
        { appendCountry: false },
      ),
    ).toBe("Little Hamlet 7, 12345 Town");
  });

  it("preserves a named premises without requiring a road or house number", () => {
    expect(
      formatAddress(
        {
          house: "Rose Cottage",
          village: "Little Village",
          postcode: "AB1 2CD",
          country_code: "gb",
        },
        { appendCountry: false },
      ),
    ).toContain("Rose Cottage");
  });

  it("uses an explicit full address when structured components cannot describe the premises", () => {
    expect(
      formatAddress({ full: "東京都千代田区丸の内1丁目", city: "千代田区", country_code: "jp" }),
    ).toBe("東京都千代田区丸の内1丁目");
  });

  it("does not replace a structured street with a conflicting full address", () => {
    expect(
      formatAddress(
        { road: "Pontstraße", house_number: "156", full: "Other Street 99", country_code: "de" },
        { appendCountry: false },
      ),
    ).toBe("Pontstraße 156");
  });

  it("trims empty premises components before choosing the full-address fallback", () => {
    expect(formatAddress({ road: " ", house: " ", full: "  Named premises, Town  " })).toBe(
      "Named premises, Town",
    );
    expect(formatAddress({ road: " ", city: " ", country_code: " " })).toBe("");
  });
});

// Derives the display name for unnamed address/building features. Nominatim's
// display_name leads with the bare house number in DE/AT/CH, so a naive
// first-segment split yields just "40"; formatStreetLine must rebuild the
// country-ordered street line instead.
describe("formatStreetLine", () => {
  it("puts the house number after the street for German addresses", () => {
    expect(
      formatStreetLine({ road: "Kinderhauser Straße", house_number: "40", country_code: "de" }),
    ).toBe("Kinderhauser Straße 40");
  });

  it("puts the house number before the street for US addresses", () => {
    expect(formatStreetLine({ road: "Market St", house_number: "1", country_code: "us" })).toBe(
      "1 Market St",
    );
  });

  it("writes the street and its number as one part of an address", () => {
    const line = (country_code: string) =>
      formatStreetLine({ road: "Calle Mayor", house_number: "12", country_code });
    expect(line("es")).toBe("Calle Mayor 12");
    expect(line("in")).toBe("12 Calle Mayor");
    expect(line("pr")).toBe("12 Calle Mayor");
  });

  it("keeps the number where a country writes it on a line of its own", () => {
    const line = (country_code: string) =>
      formatStreetLine({ road: "Main Street", house_number: "12", country_code });
    expect(line("th")).toBe("12 Main Street");
    expect(line("ir")).toBe("Main Street 12");
    expect(line("re")).toBe("12 Main Street");
  });

  it("keeps a comma within the number or the street", () => {
    expect(formatStreetLine({ road: "Broadway", house_number: "12,14", country_code: "us" })).toBe(
      "12,14 Broadway",
    );
    expect(
      formatStreetLine({ road: "Rua Augusta, loja 2", house_number: "165", country_code: "br" }),
    ).toBe("Rua Augusta, loja 2 165");
  });

  it("keeps a street's name whole", () => {
    expect(formatStreetLine({ road: "County Road", house_number: "10", country_code: "gb" })).toBe(
      "10 County Road",
    );
  });

  it("returns just the street when there is no house number", () => {
    expect(formatStreetLine({ road: "Kinderhauser Straße", country_code: "de" })).toBe(
      "Kinderhauser Straße",
    );
  });

  it("returns an empty string when there is no street", () => {
    expect(formatStreetLine({ house_number: "40", country_code: "de" })).toBe("");
  });
});

describe("formatResultLabel", () => {
  it.each([
    [
      "Germany, with the district",
      {
        road: "Hauptstraße",
        house_number: "5",
        district: "Schöneberg",
        postcode: "10827",
        city: "Berlin",
        state: "Berlin",
        country: "Germany",
        country_code: "de",
      },
      "Hauptstraße 5, Schöneberg, 10827 Berlin, Germany",
    ],
    [
      "the United Kingdom, with the postcode after the town",
      {
        road: "Downing Street",
        house_number: "10",
        postcode: "SW1A 2AA",
        city: "London",
        state: "England",
        country: "United Kingdom",
        country_code: "gb",
      },
      "10 Downing Street, London, SW1A 2AA, England, United Kingdom",
    ],
    [
      "the United States, with the state in full",
      {
        road: "Main Street",
        house_number: "5",
        postcode: "62701",
        city: "Springfield",
        state: "Illinois",
        country: "United States",
        country_code: "us",
      },
      "5 Main Street, Springfield, Illinois 62701, United States",
    ],
    [
      "Hungary, with the full stop after the number",
      {
        road: "Andrássy út",
        house_number: "22",
        postcode: "1061",
        city: "Budapest",
        country: "Hungary",
        country_code: "hu",
      },
      "Andrássy út 22., 1061 Budapest, Hungary",
    ],
  ])("writes an address in %s", (_, components, expected) => {
    expect(formatResultLabel(components)).toBe(expected);
  });

  it("starts with the name and leaves out what repeats it", () => {
    const berlin = { postcode: "10178", city: "Berlin", country_code: "de" };
    expect(
      formatResultLabel({
        ...berlin,
        name: "Berolinahaus",
        road: "Alexanderplatz",
        house_number: "1",
      }),
    ).toBe("Berolinahaus, Alexanderplatz 1, 10178 Berlin");
    expect(formatResultLabel({ ...berlin, name: "Alexanderplatz", road: "Alexanderplatz" })).toBe(
      "Alexanderplatz, 10178 Berlin",
    );
    expect(formatResultLabel({ name: "10178", postcode: "10178", country: "Germany" })).toBe(
      "10178, Germany",
    );
  });

  it("tells towns of the same name apart by their state", () => {
    expect(
      formatResultLabel({
        name: "Neustadt",
        state: "Hesse",
        country: "Germany",
        country_code: "de",
      }),
    ).toBe("Neustadt, Hesse, Germany");
  });

  it("keeps a postcode that the country's addresses leave out", () => {
    expect(
      formatResultLabel({
        road: "Calle Potosí",
        city: "La Paz",
        postcode: "0201",
        country_code: "bo",
      }),
    ).toBe("Calle Potosí, 0201 La Paz");
  });

  it("is empty when nothing is known", () => {
    expect(formatResultLabel({})).toBe("");
  });
});
