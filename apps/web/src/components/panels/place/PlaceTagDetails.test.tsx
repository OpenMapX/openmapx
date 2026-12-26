import type { DataSourceDetail } from "@openmapx/core";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { PlaceTagDetails } from "./PlaceTagDetails";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

/** A café with most of the tags the details know, including some that are never shown. */
const CAFE: Record<string, string> = {
  operator: "Stadtwerke Aachen",
  "operator:wikidata": "Q1",
  brand: "Café Kram",
  network: "Kram Group",
  email: "info@example.com",
  access: "customers",
  wheelchair: "limited",
  fee: "yes",
  charge: "2 EUR",
  indoor: "yes",
  level: "1",
  locked: "no",
  surface: "paving_stones",
  ele: "173",
  height: "12",
  "building:levels": "3",
  capacity: "40",
  stars: "4",
  smoking: "outside",
  dog: "yes",
  drinking_water: "yes",
  toilets: "yes",
  "toilets:wheelchair": "yes",
  changing_table: "yes",
  shower: "no",
  drive_through: "no",
  delivery: "yes",
  takeaway: "only",
  outdoor_seating: "yes",
  indoor_seating: "yes",
  internet_access: "wlan",
  "internet_access:fee": "customers",
  manufacturer: "Siemens",
  model: "S1",
  cuisine: "coffee_shop;cake",
  religion: "christian",
  denomination: "catholic",
  start_date: "1898..1902",
  heritage: "4",
  min_age: "18",
  "contact:facebook": "https://facebook.com/cafekram",
  "contact:instagram": "cafekram",
  "contact:mastodon": "@kram@social.example",
  description: "Small café",
};

const PRACTICAL = [
  "info@example.com <mailto:info@example.com>",
  "Partially wheelchair accessible",
  "Customers only",
  "Fee required (2 EUR)",
  "Coffee, Cakes",
  "Smoking outside only",
  "Dogs welcome",
  "Delivery",
  "Takeaway only",
  "Outdoor seating",
  "Indoor seating",
  "Wi-Fi available (free for customers)",
  "Drinking water",
  "Toilets, wheelchair accessible",
  "Changing table",
  "Facebook <https://facebook.com/cafekram>",
  "Instagram <https://www.instagram.com/cafekram>",
  "Mastodon <https://social.example/@kram>",
];

const REMAINING = [
  "Stadtwerke Aachen <https://www.wikidata.org/wiki/Q1>",
  "Café Kram (Kram Group)",
  "Christian, Catholic",
  "Indoor",
  "Level 1",
  "Unlocked",
  "Capacity 40",
  "★★★★",
  "Elevation 173 m",
  "Paving stones",
  "12 m high",
  "3 floors",
  "1898–1902",
  "Heritage site",
  "Min. age 18",
  "Siemens S1",
  "Small café",
];

/** Each shown row as its text, and each link with where it leads. */
function rows(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("p, a, dt, dd"), (element) => {
    const text = element.textContent?.trim() || element.getAttribute("aria-label") || "";
    return element.tagName === "A" ? `${text} <${element.getAttribute("href")}>` : text;
  });
}

const sorted = (values: string[]) => [...values].sort();

describe("PlaceTagDetails", () => {
  it("shows practical rows for what a visitor needs", () => {
    const { container } = render(<PlaceTagDetails osmTags={CAFE} section="practical" />);
    expect(rows(container)).toEqual(PRACTICAL);
  });

  it("shows the remaining rows for everything else it knows", () => {
    const { container } = render(<PlaceTagDetails osmTags={CAFE} section="remaining" />);
    expect(rows(container)).toEqual(REMAINING);
  });

  it("shows every row once when it is not split into sections", () => {
    const { container } = render(<PlaceTagDetails osmTags={CAFE} />);
    expect(sorted(rows(container))).toEqual(sorted([...PRACTICAL, ...REMAINING]));
  });

  it("leaves out an email the card already shows", () => {
    const { container } = render(
      <PlaceTagDetails osmTags={CAFE} section="practical" representedEmail=" INFO@example.com " />,
    );
    expect(rows(container)).toEqual(PRACTICAL.filter((row) => !row.startsWith("info@")));
  });

  it("links each email address of a place", () => {
    const { container } = render(
      <PlaceTagDetails
        osmTags={{ email: "a@example.com;b@example.com;c@example.com" }}
        representedEmail="c@example.com"
      />,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "mailto:a@example.com",
      "mailto:b@example.com",
    ]);
  });

  const CHARGERS = { "socket:type2": "2", "socket:type2:output": "22 kW", "socket:schuko": "yes" };

  it("lists the plugs of a charging station and the fuels of a filling station", () => {
    const { container } = render(
      <PlaceTagDetails osmTags={{ ...CHARGERS, "fuel:diesel": "yes", "fuel:lpg": "no" }} />,
    );
    expect(rows(container)).toEqual([
      "Type 2",
      "2 connectors, 22 kW",
      "Household socket",
      "",
      "Diesel",
    ]);
  });

  it("shows the power of a whole station when it is not known for each plug", () => {
    const { container } = render(
      <PlaceTagDetails osmTags={{ "socket:type2": "2", "charging_station:output": "22 kW" }} />,
    );
    expect(rows(container)).toEqual(["Type 2", "2 connectors", "Up to 22 kW"]);
  });

  it.each([
    ["ev-charging", 1, false],
    ["ev-charging", 0, true],
    ["parking", 1, true],
  ])("with %s details of %d sections shows the plugs: %s", (providerId, sections, shown) => {
    const dataSourceDetail = {
      providerId,
      sections: Array.from({ length: sections }, () => ({ title: "Connectors", type: "list" })),
    } as unknown as DataSourceDetail;
    const { container } = render(
      <PlaceTagDetails osmTags={CHARGERS} place={{ dataSourceDetail }} />,
    );
    expect(rows(container).includes("Household socket")).toBe(shown);
  });

  it.each([
    ["practical", { operator: "Stadtwerke Aachen", start_date: "1898" }],
    ["remaining", { wheelchair: "yes", delivery: "yes" }],
    ["all", { shower: "no", drive_through: "no", name: "Café Kram" }],
  ] as const)("renders nothing for the %s section without a row to show", (section, tags) => {
    const { container } = render(<PlaceTagDetails osmTags={tags} section={section} />);
    expect(container.innerHTML).toBe("");
  });

  it.each<[string, Record<string, string>, string[]]>([
    ["a room or area is indoors", { indoor: "room" }, ["Indoor"]],
    ["only indoor=no is outdoors", { indoor: "no" }, ["Outdoor"]],
    ["kinds of seating", { outdoor_seating: "terrace" }, ["Outdoor seating"]],
    ["a place that only delivers", { delivery: "only" }, ["Delivery only"]],
    [
      "paid internet that is not Wi-Fi",
      { internet_access: "terminal", "internet_access:fee": "yes" },
      ["Internet access (for a fee)"],
    ],
    ["dogs off the leash", { dog: "unleashed" }, ["Dogs welcome"]],
    ["several levels", { level: "0;1" }, ["Level 0, 1"]],
    ["a single floor", { "building:levels": "1" }, ["1 floor"]],
    ["a superior hotel", { stars: "4S" }, ["★★★★S"]],
    ["half a star", { stars: "2.5" }, ["2.5 ★"]],
    ["a year", { start_date: "1898" }, ["Since 1898"]],
    ["a month", { start_date: "1898-05" }, ["Since May 1898"]],
    ["an inexact date", { start_date: "C19" }, ["C19"]],
    ["a height with its own unit", { height: "40 ft" }, ["40 ft high"]],
    ["one name for two tags", { cuisine: "noodle; noodles;ramen" }, ["Noodles, Ramen"]],
  ])("reads %s", (_name, tags, expected) => {
    const { container } = render(<PlaceTagDetails osmTags={tags} />);
    expect(rows(container)).toEqual(expected);
  });

  it("leaves out what is unknown or does not apply", () => {
    const tags = {
      access: "unknown",
      wheelchair: "unknown",
      fee: "unknown",
      dog: "unknown",
      internet_access: "unknown",
      outdoor_seating: "no",
      indoor_seating: "unknown",
      heritage: "no",
      stars: "no",
    };
    const { container } = render(<PlaceTagDetails osmTags={tags} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows texts for visitors, and leaves notes between mappers to the raw tags", () => {
    const tags = {
      "description:fr": "Petit café",
      "description:en": "Small café",
      "wheelchair:description": "Ramp at the side",
      note: "Check the opening hours",
      "source:description": "survey",
    };
    const { container } = render(<PlaceTagDetails osmTags={tags} />);
    expect(rows(container)).toEqual(["Small café", "Ramp at the side"]);
    expect(screen.getByText("Wheelchair access")).toBeVisible();
  });
});
