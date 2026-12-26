import { describe, expect, it } from "vitest";
import { contactsFromOsmTags, contactValues, phoneHref } from "./contacts";

describe("contactValues", () => {
  it("splits what one tag lists and leaves out repeats and invisible marks", () => {
    expect(contactValues("+48 22 621 53 15;+48 662 214 314; +48 22 621 53 15;")).toEqual([
      "+48 22 621 53 15",
      "+48 662 214 314",
    ]);
    expect(contactValues("alaturca.jp\u200e")).toEqual(["alaturca.jp"]);
    expect(contactValues(undefined)).toEqual([]);
  });
});

describe("phoneHref", () => {
  it.each([
    ["+49 30 2280-1900", "tel:+493022801900"],
    ["+49 (0)30 2280 1900", "tel:+493022801900"],
    ["+81-(0)3-5253-4111", "tel:+81352534111"],
    ["(030) 2280 1900", "tel:03022801900"],
    ["+1-212-206-0707 x10", "tel:+12122060707"],
    ["+1-800-FLOWERS", "tel:+1800FLOWERS"],
  ])("dials %s", (number, href) => {
    expect(phoneHref(number)).toBe(href);
  });
});

describe("contactsFromOsmTags", () => {
  it("gives every number once, the mobile one last", () => {
    expect(
      contactsFromOsmTags({
        "contact:phone": "+33 1 42 71 22 27;+33 6 71 33 70 54",
        "contact:mobile": "+33671337054;+33 7 81 45 41 58",
      }).phone,
    ).toBe("+33 1 42 71 22 27; +33 6 71 33 70 54; +33 7 81 45 41 58");
    expect(contactsFromOsmTags({ mobile: "+49 157 88948011" }).phone).toBe("+49 157 88948011");
    expect(contactsFromOsmTags({ phone: "+1 212 555 0100 x10;+1 212 555 0100 x20" }).phone).toBe(
      "+1 212 555 0100 x10; +1 212 555 0100 x20",
    );
    expect(contactsFromOsmTags({}).phone).toBeUndefined();
  });

  it.each([
    ["https://a.example/path", "https://a.example/path"],
    ["www.felycity-berlin.com", "https://www.felycity-berlin.com"],
    ["instagram.com/tiba_paris", "https://instagram.com/tiba_paris"],
    ["http://a.example; http://b.example/", "http://a.example"],
    ["//a.example/menu", "https://a.example/menu"],
    ["a.example:8443/menu", "https://a.example:8443/menu"],
    ["www.münchen.example", "https://www.münchen.example"],
    ["https://bad host;https://b.example", "https://b.example"],
    ["Tamarind", undefined],
    ["javascript:alert(1)", undefined],
  ])("reads the website %s", (website, expected) => {
    expect(contactsFromOsmTags({ website }).website).toBe(expected);
  });
});
