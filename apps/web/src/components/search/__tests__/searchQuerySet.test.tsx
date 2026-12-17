/**
 * The measured search query set (W12): each query in `QUERY_SET` is pasted
 * into the search box's own row hook, `useSuggestionRows`, with AI off, and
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
import { configureApiClient } from "@openmapx/core";
import { act, renderHook } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { createQueryWrapper, createTestQueryClient } from "@/test";
import {
  type EvalCase,
  type EvalLabeledPlace,
  QUERY_SET,
} from "../../../../../../packages/core/src/search/__tests__/search-eval/cases";
import {
  expectationsHold,
  rankOf,
} from "../../../../../../packages/core/src/search/__tests__/search-eval/score";
import { useSuggestionRows } from "../useSuggestionRows";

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

interface CaseFixture {
  autocomplete: unknown[];
  aggregate: unknown[];
  brands: unknown[];
  presets: unknown[];
}

interface SharedFixture {
  chipTranslations: Record<string, unknown>;
  integrationCategories: { id: string; label: string }[];
}

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8"));
}

interface RequestRecord {
  endpoint: string;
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
function fixtureTransport(evalCase: EvalCase): Transport {
  const fixture = readFixture<CaseFixture>(evalCase.id);
  const answers: Record<string, unknown> = {
    "/api/integrations/geocoding/autocomplete": fixture.autocomplete,
    "/api/integrations/search-suggestions/search": { suggestions: fixture.aggregate },
    "/api/integrations/poi-search/brand-suggest": { matches: fixture.brands },
    "/api/integrations/poi-search/preset-suggest": { matches: fixture.presets },
  };
  return {
    baseUrl: FIXTURE_BASE,
    now: () => Date.now(),
    fetch: (url, signal) =>
      new Promise((resolve, reject) => {
        const answer = answers[url.pathname];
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
}

function usefulNow(rows: readonly AutocompleteResult[], evalCase: EvalCase): boolean {
  const first = evalCase.expect[0];
  if (!first) return false;
  const rank = rankOf(rows, first, evalCase);
  return rank !== null && rank <= first.within;
}

async function measure(evalCase: EvalCase, transport: Transport): Promise<Measurement> {
  const requests: RequestRecord[] = [];
  configureApiClient({ baseUrl: transport.baseUrl, credentials: "omit" });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const record: RequestRecord = { endpoint: url.pathname, startMs: transport.now() };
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
    ({ query }: { query: string }) =>
      useSuggestionRows({
        query,
        locale: evalCase.lang,
        suggesting: true,
        mapCenter: evalCase.center,
        mapZoom: evalCase.zoom,
        nearbyMode: false,
        stopSearch: false,
      }),
    { wrapper: createQueryWrapper(queryClient), initialProps: { query: "" } },
  );

  // The text arrives at once, as when pasted or picked from the keyboard's
  // suggestions; typing letter by letter is not measured here.
  const start = transport.now();
  rerender({ query: evalCase.query });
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
    topRows: rows.slice(0, 5).map((row) => `${row.label} (${row.type})`),
  };
  unmount();
  queryClient.clear();
  return measurement;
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
        const measurement = await measure(
          evalCase,
          LIVE_API ? liveTransport(LIVE_API) : fixtureTransport(evalCase),
        );
        measurements.push(measurement);
        if (LIVE_API) return;
        const report = `rank ${measurement.rank}; ${measurement.topRows.join("; ")}`;
        // A known gap that passes is fixed: drop `knownGap` so the case is guarded.
        expect(measurement.passed, report).toBe(!evalCase.knownGap);
        // The search settles on every query, and the stand-in is never asked
        // for something it was not recorded with.
        expect(measurement.settledMs).not.toBeNull();
        expect(measurement.aborted).toBe(0);
        expect(measurement.requests).toBeLessThanOrEqual(4);
        if (evalCase.local?.savedPlaces) expect(measurement.firstUsefulMs).toBe(0);
      },
      LIVE_API ? LIVE_TIMEOUT_MS + 5_000 : undefined,
    );
  }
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
    expect(signals).toHaveLength(4);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    rerender("coffees");
    expect(signals).toHaveLength(4);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(160));
    expect(signals).toHaveLength(8);
    unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
