/**
 * The measured search query set (W12): each query in `QUERY_SET` is pasted
 * into the search box's own row hook, `useSuggestionRows`, with AI off and on, and
 * the runner records whether the expectation held, when the first useful row
 * appeared and how many API requests the search sent.
 *
 * By default the API is a stand-in that answers every request from the
 * recorded search-eval fixtures after a fixed latency, on fake timers, so the
 * times are virtual and the run is deterministic and offline. To measure a
 * real instance instead, name its API:
 *
 *   OPENMAPX_SEARCH_EVAL_API=http://localhost:3001 \
 *   OPENMAPX_SEARCH_EVAL_REPORT=/tmp/search-eval.json \
 *     pnpm exec vitest run --project web apps/web/src/components/search/__tests__/searchQuerySet.test.tsx
 *
 * A real run uses wall-clock time and only reports; it asserts nothing about
 * relevance, because live providers change. `OPENMAPX_SEARCH_EVAL_REPORT`
 * writes the per-query results as JSON in either mode.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { AutocompleteResult } from "@openmapx/core";
import {
  API_ENDPOINTS,
  configureApiClient,
  useSearchStore,
  useSettingsStore,
} from "@openmapx/core";
import { act, renderHook } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchTextSearch } from "@/lib/launchExplore";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { createQueryWrapper, createTestQueryClient } from "@/test";
import {
  type EvalCase,
  type EvalLabeledPlace,
  QUERY_SET,
} from "../../../../../../packages/core/src/search/__tests__/search-eval/cases";
import {
  type CaseFixture,
  recordedSuggestions,
} from "../../../../../../packages/core/src/search/__tests__/search-eval/fixture";
import {
  expectationsHold,
  rankOf,
} from "../../../../../../packages/core/src/search/__tests__/search-eval/score";
import { finishSubmit } from "../searchEnter";
import { useSearchSubmission } from "../useSearchSubmission";
import { useSuggestionRows } from "../useSuggestionRows";

vi.mock("@/lib/launchExplore", () => ({ launchTextSearch: vi.fn() }));

const LIVE_API = process.env.OPENMAPX_SEARCH_EVAL_API?.trim() || null;
const REPORT_PATH = process.env.OPENMAPX_SEARCH_EVAL_REPORT?.trim() || null;
/** Every stand-in response arrives this long after its request, in virtual time. */
const FIXTURE_LATENCY_MS = 300;
const LIVE_TIMEOUT_MS = 15_000;
const FIXTURE_BASE = "http://search-eval.invalid";
const FIXTURE_DIR = join(
  import.meta.dirname,
  "../../../../../../packages/core/src/search/__tests__/search-eval/fixtures",
);

/** What the browser already holds for the current case; read by the hook mocks below. */
const session: {
  lang: string;
  labeledPlaces: EvalLabeledPlace[];
  chipTranslations: Record<string, unknown>;
  integrationCategories: { id: string; label: string }[];
} = { lang: "en", labeledPlaces: [], chipTranslations: {}, integrationCategories: [] };

vi.mock("next-intl", async () => {
  const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
  const catalogs = {
    en: (await import("@openmapx/i18n/locales/en.json")).default,
    de: (await import("@openmapx/i18n/locales/de.json")).default,
  };
  const { mockNextIntl } = await import("@/test/intl");
  // One translator per language and namespace, stable across renders like next-intl's own.
  const translators = new Map<string, ReturnType<typeof actual.createTranslator>>();
  return mockNextIntl({
    // Rows carry translated labels ("Zuhause" for home), so translate as the
    // case's language would, falling back to English like the app.
    useTranslations: (namespace?: string) => {
      const locale = session.lang === "de" ? "de" : "en";
      const key = `${locale}:${namespace ?? ""}`;
      let translator = translators.get(key);
      if (!translator) {
        translator = actual.createTranslator({
          locale,
          messages: catalogs[locale],
          namespace: namespace as never,
        });
        translators.set(key, translator);
      }
      return translator;
    },
    useLocale: () => session.lang,
  });
});

// Session data the app loads once, not per search: catalog translations, the
// listed data sources and the signed-in user's labelled places.
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useChipTranslations: () => ({ data: session.chipTranslations[session.lang] ?? {} }),
    useDataSources: () => ({ data: undefined }),
    useSession: () => ({ data: null }),
    useSavedOwner: () => "owner",
    useLabeledPlaces: () => ({ data: session.labeledPlaces }),
  };
});

vi.mock("@openmapx/integration-framework/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/integration-framework/react")>();
  return {
    ...actual,
    useIntegrationRegistry: () => ({
      getWithSearchCategory: () =>
        session.integrationCategories.map((category) => ({
          id: category.id,
          frontend: { searchCategory: category },
        })),
    }),
  };
});

interface SharedFixture {
  chipTranslations: Record<string, unknown>;
  integrationCategories: { id: string; label: string }[];
}

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8"));
}

interface RequestRecord {
  endpoint: string;
  request: string;
  startMs: number;
  endMs?: number;
  aborted?: boolean;
}

/** A transport for the API client: answers or forwards each request and records it. */
interface Transport {
  baseUrl: string;
  now(): number;
  fetch(url: URL, signal: AbortSignal | undefined): Promise<Response>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Answers from the case's recorded fixture after a fixed latency, on fake timers. */
function fixtureTransport(
  evalCase: EvalCase,
  fixture = readFixture<CaseFixture>(evalCase.id),
): Transport {
  const answers: Record<string, unknown> = {
    [API_ENDPOINTS.searchSuggestions]: {
      suggestions: recordedSuggestions(fixture, evalCase),
      attributions: [],
      partial: false,
    },
    [API_ENDPOINTS.geocode]: [],
    // No parsed alternative: compare the normal area search on both paths.
    [API_ENDPOINTS.nlpParse]: { intent: { confidence: 0, filter: { selectors: [] } } },
  };
  return {
    baseUrl: FIXTURE_BASE,
    now: () => Date.now(),
    fetch: (url, signal) =>
      new Promise((resolve, reject) => {
        const unrecorded = (url.searchParams.get("q") ?? evalCase.query) !== evalCase.query.trim();
        const answer = unrecorded
          ? { suggestions: [], attributions: [], partial: false }
          : answers[url.pathname];
        const timer = setTimeout(
          () =>
            resolve(
              answer === undefined
                ? jsonResponse({ error: "not recorded" }, 404)
                : jsonResponse(answer),
            ),
          FIXTURE_LATENCY_MS,
        );
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
  };
}

/** A GET through Node's HTTP stack: the web test setup refuses the global fetch. */
function liveGet(url: URL, signal?: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(
      url,
      { method: "GET", headers: { accept: "application/json" }, signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              headers: {
                "content-type": String(res.headers["content-type"] ?? "application/json"),
              },
            }),
          ),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function liveTransport(api: string): Transport {
  return { baseUrl: api, now: () => performance.now(), fetch: liveGet };
}

interface Measurement {
  id: string;
  kind: string;
  lang: string;
  query: string;
  knownGap: string | null;
  /** Every expectation held on the rows the search settled on. */
  passed: boolean;
  /** Rank of the first expectation among the settled rows, or null. */
  rank: number | null;
  /** Milliseconds from pasting the text to the first row meeting the first expectation. */
  firstUsefulMs: number | null;
  /** Milliseconds until the rows described the text as typed (debounced and answered). */
  settledMs: number | null;
  requests: number;
  aborted: number;
  endpoints: string[];
  topRows: string[];
  topId?: string;
  action?: string;
}

function usefulNow(rows: readonly AutocompleteResult[], evalCase: EvalCase): boolean {
  const first = evalCase.expect[0];
  if (!first) return false;
  const rank = rankOf(rows, first, evalCase);
  return rank !== null && rank <= first.within;
}

async function measure(evalCase: EvalCase, transport: Transport, aiSearchEnabled = false) {
  useSettingsStore.setState({ aiSearchEnabled });
  useSearchStore.setState({ query: evalCase.query });
  const operations: string[] = [];
  vi.mocked(launchTextSearch).mockImplementation((_, text) => {
    operations.push(`text:${text}`);
  });
  const requests: RequestRecord[] = [];
  configureApiClient({ baseUrl: transport.baseUrl, credentials: "omit" });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const record: RequestRecord = {
      endpoint: url.pathname,
      startMs: transport.now(),
      request: JSON.stringify([init?.method ?? "GET", url.href, init?.body]),
    };
    requests.push(record);
    try {
      const response = await transport.fetch(url, init?.signal ?? undefined);
      record.endMs = transport.now();
      return response;
    } catch (error) {
      record.endMs = transport.now();
      record.aborted = init?.signal?.aborted ?? false;
      throw error;
    }
  }) as typeof fetch;

  session.lang = evalCase.lang;
  session.labeledPlaces = evalCase.local?.labeledPlaces ?? [];
  useRecentSearchStore.setState({ entries: evalCase.local?.recents ?? [], destinations: [] });

  const queryClient = createTestQueryClient();
  if (evalCase.local?.savedPlaces) {
    queryClient.setQueryDefaults(["savedListPlaces"], { gcTime: Infinity });
    queryClient.setQueryData(
      ["savedListPlaces", "owner", "list"],
      evalCase.local.savedPlaces.map(({ name, address, coordinates: [lng, lat] }, i) => ({
        id: String(i),
        listId: "list",
        name,
        address,
        lng,
        lat,
        placeId: null,
      })),
    );
  }
  const { result, rerender, unmount } = renderHook(
    ({ query, submitted = false }: { query: string; submitted?: boolean }) => {
      const [lng, lat] = evalCase.center;
      const submission = useSearchSubmission({
        query,
        locale: evalCase.lang,
        surface: "map",
        directionsOpen: false,
        captureViewport: () => ({
          mapCenter: evalCase.center,
          mapBbox: { west: lng - 0.1, east: lng + 0.1, south: lat - 0.1, north: lat + 0.1 },
        }),
        executeResolvedSubmit: vi.fn(),
        cancelEnrichment: vi.fn(),
        blurInput: vi.fn(),
        searchText: (text) => launchTextSearch(null, text),
      });
      const suggestions = useSuggestionRows({
        submitted,
        query,
        locale: evalCase.lang,
        suggesting: true,
        mapCenter: evalCase.center,
        mapZoom: evalCase.zoom,
        nearbyMode: false,
        stopSearch: false,
      });
      return { ...suggestions, submission };
    },
    { wrapper: createQueryWrapper(queryClient), initialProps: { query: "", submitted: false } },
  );

  // The text arrives at once, as when pasted or picked from the keyboard's
  // suggestions; typing letter by letter is not measured here.
  const start = transport.now();
  rerender({ query: evalCase.query, submitted: false });
  let firstUsefulMs: number | null = null;
  let settledMs: number | null = null;
  const deadline = LIVE_API ? LIVE_TIMEOUT_MS : 5_000;
  for (;;) {
    const elapsed = transport.now() - start;
    const { rows, settled } = result.current;
    if (firstUsefulMs === null && usefulNow(rows, evalCase)) firstUsefulMs = elapsed;
    if (settledMs === null && settled) settledMs = elapsed;
    const inFlight = requests.some((r) => r.endMs === undefined);
    if ((settledMs !== null && !inFlight) || elapsed > deadline) break;
    if (LIVE_API) {
      await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    } else {
      await act(async () => {
        await vi.advanceTimersToNextTimerAsync();
      });
    }
  }

  const rows = result.current.rows;
  const first = evalCase.expect[0];
  const measurement: Measurement = {
    id: evalCase.id,
    kind: evalCase.kind ?? "",
    lang: evalCase.lang,
    query: evalCase.query,
    knownGap: evalCase.knownGap ?? null,
    passed: expectationsHold(rows, evalCase),
    rank: first ? rankOf(rows, first, evalCase) : null,
    firstUsefulMs: firstUsefulMs === null ? null : Math.round(firstUsefulMs),
    settledMs: settledMs === null ? null : Math.round(settledMs),
    requests: requests.length,
    aborted: requests.filter((r) => r.aborted).length,
    endpoints: requests.map((r) => r.endpoint.replace("/api/integrations/", "")),
    topId: rows[0]?.id,
    topRows: rows.slice(0, 5).map((row) => `${row.label} (${row.type})`),
  };
  if (!LIVE_API) {
    expect(requests.map((r) => new URL(JSON.parse(r.request)[1]).searchParams.get("q"))).toEqual(
      expect.arrayContaining([
        evalCase.query.trim(),
        ...(evalCase.placeLookup ? [evalCase.placeLookup] : []),
      ]),
    );
    expect(new Set(measurement.endpoints)).toEqual(new Set(["search-suggestions/search"]));
    rerender({ query: evalCase.query, submitted: true });
    await act(async () => vi.advanceTimersByTimeAsync(FIXTURE_LATENCY_MS + 5));
    const { submission } = result.current;
    expect(result.current.submitReady).toBe(true);
    act(() =>
      finishSubmit(submission.beginSubmission(), {
        ...result.current,
        ...submission,
        offline: result.current.offline !== undefined,
        query: evalCase.query,
        mapCenter: evalCase.center,
        mapZoom: evalCase.zoom,
        inputRef: { current: null },
        mapRef: { current: null },
        anchor: null,
        select: (row) => operations.push(`select:${row.id}`),
        chooseRow: (row) => operations.push(`choose:${row?.id}`),
        apply: (action) => operations.push(JSON.stringify(action)),
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(FIXTURE_LATENCY_MS + 5));
    expect(operations).toHaveLength(1);
    measurement.action = operations[0];
    const parses = requests.filter((r) => r.endpoint === API_ENDPOINTS.nlpParse);
    expect(parses).toHaveLength(
      aiSearchEnabled && operations[0]?.startsWith("text:") && evalCase.query.trim().length >= 4
        ? 1
        : 0,
    );
  }
  unmount();
  queryClient.clear();
  return {
    measurement,
    operations,
    trace: requests.filter((r) => r.endpoint !== API_ENDPOINTS.nlpParse).map((r) => r.request),
  };
}

async function liveJson<T>(api: string, path: string, params: Record<string, string> = {}) {
  const url = new URL(path, api);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await liveGet(url);
  if (!response.ok) throw new Error(`${url} → ${response.status}`);
  return (await response.json()) as T;
}

async function loadSession(): Promise<void> {
  if (!LIVE_API) {
    const shared = readFixture<SharedFixture>("_shared");
    session.chipTranslations = shared.chipTranslations;
    session.integrationCategories = shared.integrationCategories;
    return;
  }
  for (const lang of new Set(QUERY_SET.map((evalCase) => evalCase.lang))) {
    session.chipTranslations[lang] = (
      await liveJson<{ translations: unknown }>(
        LIVE_API,
        "/api/integrations/poi-search/chip-translations",
        { lang },
      )
    ).translations;
  }
  const { integrations } = await liveJson<{
    integrations: { id: string; frontend?: { searchCategory?: { id: string; label?: string } } }[];
  }>(LIVE_API, "/api/integrations");
  session.integrationCategories = integrations.flatMap((integration) => {
    const category = integration.frontend?.searchCategory;
    return category ? [{ id: category.id, label: category.label ?? category.id }] : [];
  });
}

const measurements: Measurement[] = [];
const originalFetch = globalThis.fetch;

describe(`search query set (${LIVE_API ? `live: ${LIVE_API}` : "recorded fixtures"})`, () => {
  beforeAll(async () => {
    await loadSession();
    if (!LIVE_API) vi.useFakeTimers();
  });

  afterAll(() => {
    if (!LIVE_API) vi.useRealTimers();
    globalThis.fetch = originalFetch;
    if (REPORT_PATH) {
      writeFileSync(
        REPORT_PATH,
        `${JSON.stringify(
          {
            mode: LIVE_API ? "live" : "fixtures",
            api: LIVE_API,
            fixtureLatencyMs: LIVE_API ? null : FIXTURE_LATENCY_MS,
            measuredAt: new Date().toISOString(),
            measurements,
          },
          null,
          1,
        )}\n`,
      );
    }
  });

  for (const evalCase of QUERY_SET) {
    const title = `${evalCase.kind} ${evalCase.lang} ${evalCase.id}: “${evalCase.query}”`;
    it(
      evalCase.knownGap ? `${title} is still a known gap (${evalCase.knownGap})` : title,
      async () => {
        const { measurement, trace, operations } = await measure(
          evalCase,
          LIVE_API ? liveTransport(LIVE_API) : fixtureTransport(evalCase),
        );
        measurements.push(measurement);
        if (LIVE_API) return;
        const enabled = await measure(evalCase, fixtureTransport(evalCase), true);
        expect(enabled.trace).toEqual(trace);
        expect(enabled.operations).toEqual(operations);
        expect(enabled.measurement.topRows).toEqual(measurement.topRows);
        const report = `rank ${measurement.rank}; ${measurement.topRows.join("; ")}`;
        // A known gap that passes is fixed: drop `knownGap` so the case is guarded.
        expect(measurement.passed, report).toBe(!evalCase.knownGap);
        // The search settles on every query, and the stand-in is never asked
        // for something it was not recorded with.
        expect(measurement.settledMs).not.toBeNull();
        expect(measurement.aborted).toBe(0);
        expect(measurement.requests).toBe(evalCase.placeLookup ? 2 : 1);
        if (evalCase.local?.savedPlaces) expect(measurement.firstUsefulMs).toBe(0);
      },
      LIVE_API ? LIVE_TIMEOUT_MS + 5_000 : undefined,
    );
  }
  it.skipIf(LIVE_API).each([
    ["farmacia", "pharmacies", "Pharmacy", "Apotheke"],
    ["apteka", "pharmacies", "Pharmacy", "Apotheke"],
    ["φαρμακείο", "pharmacies", "Pharmacy", "Apotheke"],
    ["supermercato", "supermarkets", "Supermarket", "Supermarkt"],
    ["カフェ", "cafes", "Cafe", "Café"],
  ] as const)("selects the localized category for %s on Enter", async (query, category, en, de) => {
    const original = QUERY_SET.find((c) => c.query === query);
    if (!original) throw new Error("Missing query fixture");
    // Replay the exact provider answers with the current app's two chip catalogs.
    const { getChipTranslations } = await import("../../../../../../packages/presets/src");
    for (const [lang, label] of [
      ["en", en],
      ["de", de],
    ] as const) {
      const previous = session.chipTranslations[lang];
      try {
        session.chipTranslations[lang] = getChipTranslations(lang);
        const c = { ...original, lang };
        const { measurement, operations } = await measure(c, fixtureTransport(c));
        expect(measurement.rank).toBe(1);
        expect(measurement.topId).toBe(`category-${category}`);
        expect(measurement.topRows[0]).toBe(`${label} (category)`);
        expect(operations).toEqual([`select:category-${category}`]);
        expect(measurement.requests).toBe(1);
        expect(measurement.aborted).toBe(0);
      } finally {
        session.chipTranslations[lang] = previous;
      }
    }
  });

  it.skipIf(LIVE_API)(
    "requires a primary address in addition to the two Athens businesses",
    async () => {
      const c = QUERY_SET.find((item) => item.id === "athens-ermou-10");
      if (!c) throw Error("Missing address case");
      const recorded = readFixture<CaseFixture>(c.id);
      if (!("autocomplete" in recorded)) throw Error("Expected separate geocoder inputs");
      // Only the two businesses are recorded. The structured address here
      // represents a distinct synthetic building, never an inferred entrance.
      const building: AutocompleteResult = {
        id: "synthetic:building",
        label: "Ερμού 10",
        type: "address",
        coordinates: [23.7327, 37.97595],
        addressEvidence: {
          source: "geocoding-nominatim",
          method: "provider-address",
          recordId: "synthetic:building",
          components: { road: "Ερμού", house_number: "10" },
        },
      };
      expect(expectationsHold(recorded.autocomplete, c)).toBe(false);
      expect(expectationsHold([{ ...building, type: "poi" }], c)).toBe(false);
      expect(expectationsHold([{ ...building, addressEvidence: undefined }], c)).toBe(false);
      const { measurement, operations } = await measure(
        c,
        fixtureTransport(c, { ...recorded, autocomplete: [...recorded.autocomplete, building] }),
      );
      expect(measurement.rank).toBe(1);
      expect(operations).toEqual(["select:synthetic:building"]);
      expect(measurement.topRows).toEqual(
        expect.arrayContaining(["The Body Shop (poi)", "Xaris Kazakos (poi)"]),
      );
    },
  );

  // These are diagnostic combinations of fixed rows, not combined-index recordings.
  it.skipIf(LIVE_API).each([
    ["aachen-eiffelturm", "osm:way/5013364", "synthetic:eiffelturm-modell", 1],
    ["aachen-tokyo", "osm:relation/1543125", "synthetic:tokyo-restaurant-aachen", 2],
  ] as const)(
    "distinguishes a missing %s destination from a ranking conflict",
    async (id, target, local, rank) => {
      const c = QUERY_SET.find((item) => item.id === `${id}-regional`);
      if (!c) throw Error("Missing regional case");
      const regional = readFixture<CaseFixture>(c.id);
      const world = readFixture<CaseFixture>(id);
      if (!("autocomplete" in regional) || !("autocomplete" in world))
        throw Error("Expected separate geocoder inputs");
      const destination = world.autocomplete.find((row) => row.id === target);
      if (!destination) throw Error("Missing target");
      const absent = await measure(c, fixtureTransport(c, regional));
      expect(absent.measurement.rank).toBeNull();
      expect(absent.measurement.topId).toBe(local);
      expect(absent.operations).toEqual([`select:${local}`]);
      for (const autocomplete of [
        [destination, ...regional.autocomplete],
        [...regional.autocomplete, destination],
      ]) {
        const { measurement, operations } = await measure(
          c,
          fixtureTransport(c, { ...regional, autocomplete }),
        );
        expect(measurement.rank).toBe(rank);
        expect(measurement.topId).toBe(rank === 1 ? target : local);
        expect(operations).toEqual([rank === 1 ? `select:${target}` : `choose:${local}`]);
        expect(measurement.requests).toBe(1);
      }
    },
  );

  it.skipIf(LIVE_API)("aborts all superseded requests before the next debounce", async () => {
    const signals: AbortSignal[] = [];
    configureApiClient({ baseUrl: FIXTURE_BASE, credentials: "omit" });
    globalThis.fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const { rerender, unmount } = renderHook(
      (query: string) =>
        useSuggestionRows({
          query,
          locale: "en",
          suggesting: true,
          mapCenter: [13.4, 52.5],
          mapZoom: 12,
          nearbyMode: false,
          stopSearch: false,
        }),
      { wrapper: createQueryWrapper(), initialProps: "coffee" },
    );
    expect(signals).toHaveLength(1);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    rerender("coffees");
    expect(signals).toHaveLength(1);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(160));
    expect(signals).toHaveLength(2);
    unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
