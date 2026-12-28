import "fake-indexeddb/auto";
import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";
import { IDBFactory } from "fake-indexeddb";
import { CacheExpiration } from "serwist";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KEEP_OFFLINE_APP_MESSAGE, keepOfflineApp as storeCopy } from "./offlineApp";
import { LEGACY_DEFAULT_CACHES } from "./swCaches";

type Listener = (event: unknown) => void;

/** What the worker reads from its events; jsdom has no service-worker events. */
class WorkerEvent {
  pending: Promise<unknown>[] = [];
  responded = false;
  constructor(
    readonly type: string,
    readonly request?: Request,
  ) {}
  respondWith(response: Promise<Response>) {
    this.responded = true;
    this.pending.push(response);
  }
  waitUntil(work: Promise<unknown>) {
    this.pending.push(work);
  }
}

let stored: Map<string, Map<string, Response>>;
let listeners: { type: string; listener: Listener }[];

/** Loads the worker with Serwist's own routing over an in-memory Cache Storage. */
beforeEach(async () => {
  stored = new Map();
  listeners = [];
  vi.stubGlobal("ExtendableEvent", WorkerEvent);
  vi.stubGlobal("FetchEvent", WorkerEvent);
  vi.stubGlobal("__WB_DISABLE_DEV_LOGS", true);
  vi.stubGlobal("clients", { claim: vi.fn() });
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("__SW_BUILD_ID__", "test");
  vi.stubGlobal("__SW_BUILD_FILES__", ["/_next/static/chunks/app.js", "/_next/static/panel.js"]);
  vi.stubGlobal("__MAPLIBRE_VERSION__", "1.0.0");
  vi.stubGlobal("skipWaiting", vi.fn());
  vi.stubGlobal("registration", { scope: `${location.origin}/` });
  const urlOf = (key: Request | string) =>
    typeof key === "string" ? new URL(key, location.origin).href : key.url;
  vi.stubGlobal("caches", {
    keys: async () => [...stored.keys()],
    delete: async (name: string) => stored.delete(name),
    match: async (key: Request, { cacheName }: { cacheName: string }) =>
      stored.get(cacheName)?.get(key.url)?.clone(),
    open: async (name: string) => {
      const entries = stored.get(name) ?? new Map<string, Response>();
      stored.set(name, entries);
      return {
        match: async (key: Request | string) => entries.get(urlOf(key))?.clone(),
        put: async (key: Request | string, response: Response) =>
          void entries.set(urlOf(key), response),
        delete: async (key: Request | string) => entries.delete(urlOf(key)),
        keys: async () => [...entries.keys()].map((url) => new Request(url)),
      };
    },
  });
  vi.spyOn(self, "addEventListener").mockImplementation((type: string, listener: unknown) => {
    if (typeof listener === "function") listeners.push({ type, listener: listener as Listener });
  });
  vi.resetModules();
  const workerModule = "../sw";
  await import(workerModule);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function dispatch(event: WorkerEvent) {
  for (const { type, listener } of listeners) if (type === event.type) listener(event);
  // Work can extend the event with more work.
  while (event.pending.length > 0) await Promise.all(event.pending.splice(0));
}

/** Requests a path through the worker and returns the caches that now hold it. */
async function cachesHolding(
  path: string,
  headers: Record<string, string> = {},
  cache: RequestCache = "default",
) {
  const request = new Request(new URL(path, location.origin), { headers, cache });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("body", { headers: { "Cache-Control": "public" } })),
  );
  const event = new WorkerEvent("fetch", request);
  await dispatch(event);
  const names = [...stored].filter(([, entries]) => entries.has(request.url)).map(([name]) => name);
  return { handled: event.responded, names };
}

it.each([
  ["an account page's data", "/settings/privacy?_rsc=1abc", { RSC: "1" }],
  ["a prefetched page's data", "/admin/users?_rsc=1abc", { RSC: "1", "Next-Router-Prefetch": "1" }],
  ["a share page's data", "/s/secret-token?_rsc=1abc", { RSC: "1" }],
  ["a document fetched by a script", "/settings", { "Content-Type": "text/html" }],
  ["the update status", "/update-status", {}],
  ["an unknown JSON file", "/anything.json", {}],
  ["an unknown image", "/uploads/photo.png", {}],
  ["the packaged time zone outlines", "/api/integrations/overlay-sun-time/timezones", {}],
] as [string, string, Record<string, string>][])(
  "leaves %s to the browser",
  async (_name, path, headers) => {
    expect(await cachesHolding(path, headers)).toEqual({ handled: false, names: [] });
  },
);

it.each([
  ["/_next/static/chunks/app.js", CACHE_STORAGE_NAMES.staticAssets],
  ["/_next/static/css/app.css", CACHE_STORAGE_NAMES.staticAssets],
  ["/fonts/material-icons.css", CACHE_STORAGE_NAMES.publicAssets],
  ["/fonts/MaterialIcons-Regular.woff2", CACHE_STORAGE_NAMES.publicAssets],
  ["/icons/app/icon-192.png", CACHE_STORAGE_NAMES.publicAssets],
  ["/osm-logo.svg", CACHE_STORAGE_NAMES.publicAssets],
])("keeps the public file %s in %s", async (path, name) => {
  expect(await cachesHolding(path)).toEqual({ handled: true, names: [name] });
});

it("neither keeps nor uses a page that a proxy gave for a file", async () => {
  const signIn = () => new Response("sign in", { headers: { "Content-Type": "text/html" } });
  const path = "/_next/static/panel.js";
  const url = `${location.origin}${path}`;
  const files = CACHE_STORAGE_NAMES.staticAssets;
  serve({ [path]: signIn });
  await dispatch(new WorkerEvent("fetch", new Request(url)));
  expect(stored.get(files)?.has(url)).toBeFalsy();

  serve({ "/": () => mapPage("map"), ...buildFiles });
  await keepOfflineApp(true);
  stored.set(files, new Map([[url, signIn()]]));
  expect(await openOffline(path)).toBe("panel");
});

it("asks for any other API answer without storing it", async () => {
  const path = "/api/integrations/overlay-sun-time/other";
  expect(await cachesHolding(path)).toEqual({ handled: true, names: [] });
  expect(fetch).toHaveBeenCalledWith(expect.any(Request), { cache: "no-store" });
});

async function rememberRecentMapData(enabled: boolean) {
  await dispatch(
    Object.assign(new WorkerEvent("message"), {
      data: { type: "SET_RECENT_MAP_DATA_CACHE_ENABLED", enabled },
      ports: [{ postMessage: vi.fn() }],
    }),
  );
}

it.each([
  ["cells", "cells/2074/1409?r=1", CACHE_STORAGE_NAMES.apiLandmarkCells],
  ["models", `models/provider/${"a".repeat(64)}.glb`, CACHE_STORAGE_NAMES.apiLandmarkModels],
])("keeps viewed landmark %s only while the setting is on", async (_kind, path, name) => {
  const view = () => cachesHolding(`/api/integrations/landmark-models/${path}`, {}, "no-store");
  // The browser's own cache, which the setting cannot clear, never gets a copy.
  const askedWithoutStoring = () =>
    vi.mocked(fetch).mock.calls.every(([request]) => (request as Request).cache === "no-store");

  expect(await view()).toEqual({ handled: true, names: [] });
  expect(askedWithoutStoring()).toBe(true);

  await rememberRecentMapData(true);
  expect(await view()).toEqual({ handled: true, names: [name] });
  expect(fetch).toHaveBeenCalledOnce();
  expect(askedWithoutStoring()).toBe(true);
  await view();
  expect(fetch).not.toHaveBeenCalled();

  await rememberRecentMapData(false);
  expect(stored.has(name)).toBe(false);
});

it("removes what earlier workers stored through the default rules", async () => {
  const url = `${location.origin}/s/secret-token?_rsc=1abc`;
  const expiration = new CacheExpiration("pages-rsc", { maxAgeSeconds: 3600 });
  await expiration.updateTimestamp(url);
  for (const name of [...LEGACY_DEFAULT_CACHES, CACHE_STORAGE_NAMES.staticAssets])
    stored.set(name, new Map([[url, new Response("old")]]));

  await dispatch(new WorkerEvent("activate"));

  for (const name of LEGACY_DEFAULT_CACHES) expect(stored.has(name), name).toBe(false);
  expect(stored.has(CACHE_STORAGE_NAMES.staticAssets)).toBe(true);
  expect(await expiration.isURLExpired(url)).toBe(true);
});

/** The network as the worker sees it: the server's answers, or none without a connection. */
function serve(answers: Record<string, () => Response> | null) {
  const network = vi.fn(async (input: Request | string, _init?: RequestInit) => {
    const { pathname } = new URL(typeof input === "string" ? input : input.url, location.origin);
    const answer = answers?.[pathname];
    if (!answer) throw new TypeError("Failed to fetch");
    return answer();
  });
  vi.stubGlobal("fetch", network);
  return network;
}

const mapPage = (text: string, date = new Date()) => {
  const html = `<html lang="en">${text}<script src="/_next/static/chunks/app.js"></script>`;
  return new Response(html, { headers: { "Cache-Control": "no-store", Date: date.toUTCString() } });
};
const buildFiles = {
  "/_next/static/chunks/app.js": () => new Response("app"),
  "/_next/static/panel.js": () => new Response("panel"),
};

/** Asks for the copy as a page does and returns what the worker answers. */
async function keepOfflineApp(keep: boolean, language = "en") {
  const data = { type: KEEP_OFFLINE_APP_MESSAGE, keep, language };
  const port = { postMessage: vi.fn() };
  await dispatch(Object.assign(new WorkerEvent("message"), { data, ports: [port] }));
  return port.postMessage.mock.lastCall?.[0];
}

/** What a request gets without a connection. */
async function openOffline(path: string, mode?: RequestMode) {
  serve(null);
  const request = new Request(new URL(path, location.origin));
  if (mode) Object.defineProperty(request, "mode", { value: mode });
  const event = new WorkerEvent("fetch", request);
  let answer: Promise<Response> | undefined;
  event.respondWith = (response) => {
    answer = response;
  };
  await dispatch(event);
  return answer?.then((response) => response.text());
}

function rememberOfflinePage() {
  stored.set(
    "openmapx:app-shell-test",
    new Map([[`${location.origin}/offline`, new Response("offline page")]]),
  );
}

it("opens the map without a connection from a copy that holds nothing of the account", async () => {
  rememberOfflinePage();
  const network = serve({ "/": () => mapPage("map"), ...buildFiles });
  expect(await keepOfflineApp(true, "de")).toEqual({ kept: true });

  expect(network).toHaveBeenCalledWith(
    "/",
    expect.objectContaining({ credentials: "omit", headers: { "Accept-Language": "de" } }),
  );
  // The phone app looks for the mark when the page does not connect.
  const page = '<html data-openmapx-stored-copy lang="en">map';
  expect(await openOffline("/?q=Berlin", "navigate")).toContain(page);
  // The panel's code was never loaded by a page.
  expect(await openOffline("/_next/static/panel.js")).toBe("panel");
  // Every other address needs content the copy does not have.
  expect(await openOffline("/s/secret-token", "navigate")).toBe("offline page");

  expect(await keepOfflineApp(false)).toEqual({ kept: false });
  expect(await openOffline("/", "navigate")).toBe("offline page");
});

it("renews the copy once a day and for another language", async () => {
  const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  serve({ "/": () => mapPage("yesterday", dayAgo), ...buildFiles });
  await keepOfflineApp(true);
  serve({ "/": () => mapPage("today") });
  await keepOfflineApp(true);
  expect(await openOffline("/", "navigate")).toContain("today");

  const network = serve({});
  await keepOfflineApp(true);
  expect(network).not.toHaveBeenCalled();

  serve({ "/": () => mapPage("heute"), ...buildFiles });
  await keepOfflineApp(true, "de");
  expect(await openOffline("/", "navigate")).toContain("heute");
  expect([...stored.keys()].filter((name) => name.includes("offline-app"))).toHaveLength(1);
});

it.each([
  [
    "a file is missing",
    {
      "/": () => mapPage("new"),
      ...buildFiles,
      "/_next/static/panel.js": () => new Response("", { status: 404 }),
    },
  ],
  [
    "a proxy answers for a file with a page of its own",
    {
      "/": () => mapPage("new"),
      ...buildFiles,
      "/_next/static/panel.js": () =>
        new Response("sign in", { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    },
  ],
  [
    "the server runs another build",
    {
      "/": () => mapPage('new<script src="/_next/static/chunks/other.js"></script>'),
      ...buildFiles,
    },
  ],
  ["the page asks for a sign-in", { "/": () => new Response("sign in") }],
  ["the server fails", { "/": () => new Response("", { status: 502 }) }],
] as [string, Record<string, () => Response>][])(
  "keeps the previous copy while %s",
  async (_name, answers) => {
    rememberOfflinePage();
    stored.set(
      `${CACHE_STORAGE_NAMES.offlineAppPrefix}previous-en`,
      new Map([[`${location.origin}/__openmapx/map`, new Response("previous")]]),
    );
    serve(answers);
    expect(await keepOfflineApp(true)).toEqual({ kept: true });
    expect(await openOffline("/", "navigate")).toBe("previous");
  },
);

it("stops downloading once a file fails, and clears away what an earlier build left unfinished", async () => {
  const unfinished = `${CACHE_STORAGE_NAMES.offlineAppPrefix}earlier-en`;
  stored.set(unfinished, new Map([[`${location.origin}/_next/static/old.js`, new Response("")]]));
  const network = serve({ "/": () => mapPage("new"), ...buildFiles });
  const files = Array.from({ length: 40 }, (_, at) => `/_next/static/missing-${at}.js`);
  const copy = storeCopy({
    buildId: "test",
    files: [...files, "/_next/static/chunks/app.js"],
    language: "en",
  });
  await expect(copy).rejects.toThrow("Failed to fetch");

  const asked = network.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(network).toHaveBeenCalledTimes(asked);
  expect(asked).toBeLessThan(10);
  expect(stored.has(unfinished)).toBe(false);
  expect(await keepOfflineApp(true)).toEqual({ kept: true });
});
