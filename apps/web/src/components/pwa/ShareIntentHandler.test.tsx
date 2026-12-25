import { useSearchStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { DEEPLINK_OPEN_EVENT } from "@/lib/deepLink";
import { ShareIntentHandler } from "./ShareIntentHandler";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
beforeEach(() => {
  window.history.replaceState(null, "", "/");
  useSearchStore.getState().setQuery("");
});
it("consumes native warm search requests and repeated identical requests", () => {
  const view = render(<ShareIntentHandler />);
  for (let i = 0; i < 2; i++) {
    useSearchStore.getState().setQuery("");
    act(() => {
      window.history.replaceState(null, "", "/?query=Main+Street&map=1,2,13,0,0");
      window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    });
    expect(useSearchStore.getState().query).toBe("Main Street");
    expect(window.location.search).toBe("?map=1%2C2%2C13%2C0%2C0");
  }
  view.unmount();
  window.history.replaceState(null, "", "/?query=ignored");
  window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
  expect(window.location.search).toBe("?query=ignored");
});
it("still consumes cold PWA geo requests while preserving unrelated state", () => {
  window.history.replaceState(null, "", "/?geo=geo%3A0%2C0%3Fq%3DMunich&panel=saved#anchor");
  render(<ShareIntentHandler />);
  expect(useSearchStore.getState().query).toBe("Munich");
  expect(window.location.search).toBe("?panel=saved");
  expect(window.location.hash).toBe("#anchor");
});
it.each([
  ["query", "Brandenburger Tor\nhttps://www.google.com/maps/@52.5163,13.3777,17z", null],
  ["query", "https://maps.apple.com/?ll=52.5163,13.3777&q=Tor", "Tor"],
  ["geo", "geo:52.5163,13.3777", "52.5163,13.3777"],
  ["geo", "geo%3A52.5163%2C13.3777", "52.5163,13.3777"],
])("opens the position in a shared %s: %s", (key, value, name) => {
  window.history.replaceState(null, "", `/?${new URLSearchParams({ [key]: value })}`);
  const opened = vi.fn();
  window.addEventListener(DEEPLINK_OPEN_EVENT, opened, { once: true });
  render(<ShareIntentHandler />);
  const link = new URLSearchParams(window.location.search);
  expect(link.get("placeLocation")).toBe("52.5163,13.3777");
  if (name) expect(link.get("placeName")).toBe(name);
  expect(link.has(key)).toBe(false);
  expect(opened).toHaveBeenCalledOnce();
  expect(useSearchStore.getState().query).toBe("");
});
it("keeps every stop of a shared route on this server", () => {
  const route = "panel=directions&waypoint=50%2C6&waypoint=51%2C7";
  const query = `${window.location.origin}/?${route}`;
  window.history.replaceState(null, "", `/?${new URLSearchParams({ query, panel: "saved" })}`);
  render(<ShareIntentHandler />);
  expect(window.location.search).toBe(`?${route}`);
});
it.each([
  ["Brandenburger Tor\nhttps://maps.app.goo.gl/example", "Brandenburger Tor"],
  ["https://maps.app.goo.gl/example", "https://maps.app.goo.gl/example"],
  [
    "Tor\nhttps://www.openstreetmap.org/way/518071791#map=17/52.51/13.36",
    "https://www.openstreetmap.org/way/518071791#map=17/52.51/13.36",
  ],
])("puts the words of a share without a position in the search box: %j", (shared, query) => {
  window.history.replaceState(null, "", `/?${new URLSearchParams({ query: shared })}`);
  render(<ShareIntentHandler />);
  expect(useSearchStore.getState().query).toBe(query);
  expect(window.location.search).toBe("");
});
