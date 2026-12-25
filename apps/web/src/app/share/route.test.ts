import { NextRequest } from "next/server";
import { expect, it } from "vitest";
import { GET } from "./route";

const query = (share: Record<string, string>) => {
  const response = GET(new NextRequest(`https://maps.example/share?${new URLSearchParams(share)}`));
  const target = new URL(response.headers.get("location") ?? "");
  expect(target.origin + target.pathname).toBe("https://maps.example/");
  return target.searchParams.get("query");
};

it.each([
  [
    "keeps the name beside a shortened link",
    {
      title: "Brandenburger Tor",
      text: "Brandenburger Tor\nPariser Platz, 10117 Berlin\n\nhttps://maps.app.goo.gl/example",
    },
    "Brandenburger Tor\nPariser Platz, 10117 Berlin\nhttps://maps.app.goo.gl/example",
  ],
  [
    "puts a link inside the text on its own line",
    { text: "Café Central https://cafe.example/ in Wien" },
    "Café Central\nhttps://cafe.example/\nin Wien",
  ],
  [
    "names a bare link by its title",
    { title: "Café Central", text: "https://cafe.example/", url: "https://cafe.example/" },
    "Café Central\nhttps://cafe.example/",
  ],
  ["takes a title alone", { title: " Wien ", text: " " }, "Wien"],
])("%s", (_name, share, expected) => {
  expect(query(share as Record<string, string>)).toBe(expected);
});

it("opens the map when nothing usable was shared", () => {
  expect(query({ text: "  " })).toBeNull();
});
