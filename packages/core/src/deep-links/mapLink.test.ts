import { describe, expect, it } from "vitest";
import { parseMapLink } from "./mapLink";

describe("parseMapLink", () => {
  it.each([
    ["geo:52.5163,13.3777", ""],
    ["geo:52.5163,13.3777;u=35", ""],
    ["geo:52.5163,13.3777,35", ""],
    ["geo:0,0?q=52.5163,13.3777(Brandenburger Tor)", "Brandenburger Tor"],
    ["https://www.google.com/maps/@52.5163,13.3777,17z", ""],
    ["https://www.google.com/maps/search/?api=1&query=52.5163%2C13.3777", ""],
    ["https://www.google.de/maps/search/52.5163,+13.3777?entry=ttu", ""],
    ["https://maps.google.com/?q=52.5163,13.3777", ""],
    ["https://www.google.com/maps/place/Cafe+Mitte/@52.5163,13.3777,17z", "Cafe Mitte"],
    [
      "https://www.google.com/maps/place/Brandenburger+Tor/@52.51,13.36,15z/data=!3m1!4b1!4m6!3m5!1s0x47a851c655f20989:0x26bbfb4e84674c63!8m2!3d52.5163!4d13.3777!16zL20vMDF3cHk?entry=ttu",
      "Brandenburger Tor",
    ],
    [
      "https://www.google.com/maps/place/52%C2%B030'58.7%22N+13%C2%B022'39.7%22E/@52.5163,13.3751,17z/data=!3m1!4b1!4m4!3m3!8m2!3d52.5163!4d13.3777",
      "",
    ],
    ["https://www.google.com/maps/place/52.5163,13.3777/@52.51,13.36,17z", ""],
    ["https://maps.apple.com/?ll=52.5163,13.3777&q=Brandenburger%20Tor", "Brandenburger Tor"],
    [
      "https://maps.apple.com/place?address=Pariser+Platz&coordinate=52.5163,13.3777&name=Tor",
      "Tor",
    ],
    ["https://www.openstreetmap.org/?mlat=52.5163&mlon=13.3777#map=19/52.51/13.36", ""],
    ["https://www.openstreetmap.org/#map=19/52.5163/13.3777&layers=T", ""],
  ])("finds the position in %s", (link, name) => {
    expect(parseMapLink(link)).toEqual({ lngLat: [13.3777, 52.5163], name });
  });

  it.each([
    ["geo:0,0?q=Frankfurt+Hauptbahnhof", "Frankfurt Hauptbahnhof"],
    ["https://www.google.com/maps/place/Caf%C3%A9+Central/", "Café Central"],
    ["https://www.google.com/maps/search/coffee+shop/@48.137,11.575,15z", "coffee shop"],
    ["https://maps.google.co.uk/maps?q=10+Downing+Street", "10 Downing Street"],
    ["https://maps.apple.com/?address=Pariser+Platz,+Berlin", "Pariser Platz, Berlin"],
    ["https://maps.apple.com/search?query=pizza&center=52.5163,13.3777", "pizza"],
  ])("finds the words to search for in %s", (link, name) => {
    expect(parseMapLink(link)).toEqual({ lngLat: null, name });
  });

  it.each([
    ["https://www.openstreetmap.org/way/518071791", "osm:way/518071791"],
    ["https://openstreetmap.org/node/240109189/history#map=17/52.5/13.3", "osm:node/240109189"],
  ])("names the element of %s, not the area it was seen in", (link, osmId) => {
    expect(parseMapLink(link)).toEqual({ lngLat: null, name: "", osmId });
  });

  it.each([
    "Brandenburger Tor",
    "52.5163, 13.3777",
    "geo:91,13",
    "geo:0,0?q=91,13",
    "geo:52,13;crs=epsg:4326",
    "http://www.google.com/maps/@52.5163,13.3777,17z",
    "https://www.google.com/search?q=Brandenburger+Tor",
    "https://www.google.com/maps/dir/Berlin/Munich/@50,11,7z",
    "https://www.google.com/maps/place/%ZZ/",
    "https://www.google.com/maps/place/Station/@91,11,17z",
    "https://google.com.evil.example/maps/@52.5163,13.3777,17z",
    "https://user@www.google.com/maps/@52.5163,13.3777,17z",
    "https://maps.app.goo.gl/example",
    "https://maps.apple.com/",
    "https://www.openstreetmap.org/user/example",
    "https://example.com/#map=19/52.5163/13.3777",
  ])("reads no place in %s", (text) => {
    expect(parseMapLink(text)).toBeNull();
  });
});
