// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ActiveAlert,
  type FixInput,
  type RoadConditionEvent,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import {
  type NavIncidentResource,
  useNavIncidentResource,
} from "@openmapx/integration-framework/react";
import type { Route } from "@openmapx/provider-kit/routing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNavAlerts } from "@/lib/navigation/useNavAlerts";
import { useNavigationEngine } from "@/lib/navigation/useNavigationEngine";
import { nth } from "@/test";
import { NavIncidentsProvider } from "./NavIncidentsProvider";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));

let fixHandler: ((fix: FixInput) => void) | null = null;
vi.mock("@/lib/useWatchPosition", () => ({
  useWatchPosition: (_active: boolean, onFix: (f: FixInput) => void) => {
    fixHandler = onFix;
  },
}));
vi.mock("@/lib/navigation/useNavigationVoice", () => ({ useNavigationVoice: () => vi.fn() }));

const fetchDirections = vi.fn();
const fetchRoadConditionsWithStatus = vi.fn();
const fetchRoadAlerts = vi.fn();
const projectEventsToRouteSpy = vi.fn();
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    fetchDirections: (...a: unknown[]) => fetchDirections(...a),
    fetchRoadConditionsWithStatus: (...a: unknown[]) => fetchRoadConditionsWithStatus(...a),
    fetchRoadAlerts: (...a: unknown[]) => fetchRoadAlerts(...a),
    useCountryFromCoordinates: () => ({ data: null }),
    projectEventsToRoute: (
      ...a: Parameters<typeof actual.projectEventsToRoute>
    ): ReturnType<typeof actual.projectEventsToRoute> => {
      projectEventsToRouteSpy(...a);
      return actual.projectEventsToRoute(...a);
    },
  };
});

// A straight ~6.82 km west→east route at latitude 52.
const geometry: [number, number][] = [
  [13.0, 52.0],
  [13.1, 52.0],
];
function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    distance: 6820,
    duration: 400,
    geometry,
    legs: [],
    mode: "driving",
    steps: [{ instruction: "Head east", distance: 6820, duration: 400, coordinates: geometry }],
    ...overrides,
  } as unknown as Route;
}
const route = makeRoute();

/** ~500 m ahead of the route start, ~3 m off the corridor — inside every approach window used below. */
function closureEvent(id: string): RoadConditionEvent {
  return {
    id,
    source: "s",
    provider: "p",
    kind: "closure",
    type: "closure",
    severity: { label: "critical" },
    certainty: "observed",
    temporality: "live",
    planned: false,
    geometry: { type: "Point", coordinates: [13.00733, 52.00003] },
    headline: [{ lang: "en", text: `closure ${id}` }],
    validity: { status: "active" },
    effects: [
      {
        id: `${id}/closure`,
        kind: "closure",
        v: 1,
        scope: "road",
        applicability: { kind: "all" },
        compliance: "mandatory",
        normalization: "complete",
      },
    ],
    origin: "feed",
    attribution: { provider: "s" },
    fetchedAt: "2026-09-11T12:00:00Z",
  };
}

function ok(events: RoadConditionEvent[]) {
  return { ok: true, events };
}
function fail() {
  return { ok: false, events: [] as RoadConditionEvent[] };
}

const alertsBox: { current: ActiveAlert | null } = { current: null };
const layerBox: { current: NavIncidentResource | null } = { current: null };

function EngineHarness() {
  const resource = useNavIncidentResource();
  useNavigationEngine(resource);
  return null;
}

function AlertsHarness() {
  const resource = useNavIncidentResource();
  alertsBox.current = useNavAlerts(resource);
  return null;
}

/** A map-layer consumer outside the navigation view, as an integration's prompt is. */
function LayerConsumerHarness() {
  layerBox.current = useNavIncidentResource();
  return null;
}

function Harness() {
  return (
    <NavIncidentsProvider>
      <EngineHarness />
      <AlertsHarness />
      <LayerConsumerHarness />
    </NavIncidentsProvider>
  );
}

function renderHarness() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
}

const START_WAYPOINTS: [[number, number], [number, number]] = [nth(geometry, 0), nth(geometry, 1)];

async function flush(times = 3) {
  await act(async () => {
    for (let i = 0; i < times; i++) await Promise.resolve();
  });
}

describe("ground-navigation incident consumers share one resource", () => {
  beforeEach(() => {
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: true });
    fixHandler = null;
    alertsBox.current = null;
    layerBox.current = null;
    fetchDirections.mockReset();
    fetchRoadConditionsWithStatus.mockReset();
    fetchRoadAlerts.mockReset().mockResolvedValue([]);
    projectEventsToRouteSpy.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => useNavigationStore.getState().stopNavigation());
  });

  it("issues exactly one road-conditions request on mount, and one per 120 s refresh", async () => {
    vi.useFakeTimers();
    fetchRoadConditionsWithStatus.mockResolvedValue(ok([]));
    useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
    renderHarness();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(1);

    fetchRoadConditionsWithStatus.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(1);
  });

  it("projects incidents once per successful revision, not once per consumer", async () => {
    fetchRoadConditionsWithStatus.mockResolvedValue(ok([closureEvent("c1")]));
    useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
    renderHarness();
    await flush();
    expect(projectEventsToRouteSpy).toHaveBeenCalledTimes(1);
  });

  it("a first-round fetch failure must not arm an empty closure baseline", async () => {
    fetchDirections.mockResolvedValue({ routes: [route], activeRouteIndex: 0 });
    let call = 0;
    fetchRoadConditionsWithStatus.mockImplementation(() =>
      Promise.resolve(call++ === 0 ? fail() : ok([closureEvent("c1")])),
    );
    useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
    renderHarness();
    await flush();

    // Establish progress so the closure-reroute effect has something to check against.
    act(() => fixHandler?.({ coords: [13.0, 52.0], accuracy: 5, speed: 0, timestampMs: 1000 }));

    // Force a second round without waiting on the 120 s interval: toggling both
    // settings off and back on flips `fetchEnabled` false→true, which the
    // fetch effect depends on.
    act(() => useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false }));
    act(() => useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: true }));
    await flush();

    // The closure only exists from this point on — it was part of the FIRST
    // successful baseline, so it must not read as "new" and trigger a reroute.
    expect(fetchDirections).not.toHaveBeenCalledWith(
      expect.objectContaining({ avoidClosures: true }),
    );
  });

  it.each(["partial", "truncated"])(
    "warns on a new route's first %s response without arming its reroute baseline",
    async (flag) => {
      vi.useFakeTimers();
      fetchDirections.mockResolvedValue({ routes: [], activeRouteIndex: 0 });
      fetchRoadConditionsWithStatus
        .mockResolvedValueOnce(ok([closureEvent("old-route")]))
        .mockResolvedValueOnce({ ...ok([closureEvent("warning")]), [flag]: true })
        .mockResolvedValueOnce(ok([closureEvent("baseline")]));
      useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
      renderHarness();
      act(() =>
        fixHandler?.({ coords: [13.001, 52.0], accuracy: 5, speed: 0, timestampMs: Date.now() }),
      );
      await flush();
      expect(alertsBox.current?.alert.id).toBe("old-route");

      const replacement = makeRoute();
      act(() => useNavigationStore.getState().applyReroute(replacement));
      act(() =>
        fixHandler?.({ coords: [13.0, 52.0], accuracy: 5, speed: 0, timestampMs: Date.now() }),
      );
      await flush();
      expect(alertsBox.current?.alert.id).toBe("warning");
      expect(layerBox.current).toMatchObject({
        routeIdentity: replacement,
        incidents: [{ id: "warning", closesRoad: true }],
        status: "stale",
        successfulRevision: 0,
      });
      expect(useNavigationStore.getState().liveDataUnavailable).toBe(true);

      await act(async () => vi.advanceTimersByTimeAsync(120_000));
      expect(layerBox.current).toMatchObject({
        incidents: [{ id: "baseline" }],
        status: "fresh",
        successfulRevision: 1,
      });
      expect(fetchDirections).not.toHaveBeenCalled();
    },
  );

  it("merges incomplete refreshes by id until a complete answer can clear the warnings", async () => {
    vi.useFakeTimers();
    fetchDirections.mockResolvedValue({ routes: [], activeRouteIndex: 0 });
    const updated = { ...closureEvent("second"), headline: [{ lang: "en", text: "Updated" }] };
    fetchRoadConditionsWithStatus
      .mockResolvedValueOnce(ok([closureEvent("first")]))
      .mockResolvedValueOnce({ ...ok([closureEvent("second")]), partial: true })
      .mockResolvedValueOnce({ ...ok([updated]), truncated: true })
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(ok([]));
    useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
    renderHarness();
    await flush();
    act(() =>
      fixHandler?.({ coords: [13.0, 52.0], accuracy: 5, speed: 0, timestampMs: Date.now() }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(layerBox.current?.incidents.map((a) => a.id)).toEqual(["first", "second"]);
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(layerBox.current).toMatchObject({
      incidents: [{ id: "first" }, { id: "second", headline: updated.headline }],
      status: "stale",
      successfulRevision: 1,
    });
    expect(useNavigationStore.getState().liveDataUnavailable).toBe(true);
    expect(fetchDirections).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(layerBox.current).toMatchObject({
      incidents: [],
      status: "fresh",
      successfulRevision: 2,
    });
    expect(useNavigationStore.getState().liveDataUnavailable).toBe(false);
  });

  it("a refresh failure retains the previous route's incidents as stale and sets liveDataUnavailable", async () => {
    vi.useFakeTimers();
    fetchRoadConditionsWithStatus.mockResolvedValue(ok([closureEvent("c1")]));
    useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
    renderHarness();
    // Zero speed: the coasting driver keeps ticking through the 120 s advance
    // below without ever moving `alongMeters`, so it can't itself push the
    // incident out of range or across a bucket boundary.
    act(() =>
      fixHandler?.({ coords: [13.0, 52.0], accuracy: 5, speed: 0, timestampMs: Date.now() }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(alertsBox.current?.alert.id).toBe("c1");

    // The scheduled 120 s refresh — same route, same bucket — fails.
    fetchRoadConditionsWithStatus.mockResolvedValue(fail());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(alertsBox.current?.alert.id).toBe("c1");
    expect(useNavigationStore.getState().liveDataUnavailable).toBe(true);
  });

  it("a route change clears the previous route's incidents before the new response arrives", async () => {
    fetchRoadConditionsWithStatus.mockResolvedValue(ok([closureEvent("c1")]));
    useNavigationStore.getState().startGroundNavigation(route, "driving", START_WAYPOINTS);
    renderHarness();
    act(() => fixHandler?.({ coords: [13.0, 52.0], accuracy: 5, speed: 0, timestampMs: 1000 }));
    await flush();
    expect(alertsBox.current?.alert.id).toBe("c1");

    let releaseSecondRoute: (v: { ok: boolean; events: RoadConditionEvent[] }) => void = () => {};
    const pending = new Promise<{ ok: boolean; events: RoadConditionEvent[] }>((resolve) => {
      releaseSecondRoute = resolve;
    });
    fetchRoadConditionsWithStatus.mockReset();
    fetchRoadConditionsWithStatus.mockReturnValue(pending);

    const routeB = makeRoute({ distance: 9000 });
    act(() =>
      useNavigationStore.getState().startGroundNavigation(routeB, "driving", START_WAYPOINTS),
    );
    act(() => fixHandler?.({ coords: [13.0, 52.0], accuracy: 5, speed: 0, timestampMs: 2000 }));
    await act(async () => {
      await Promise.resolve();
    });

    // The new route's fetch is still pending — the old route's incident must
    // already be gone, not lingering until the new response resolves.
    expect(alertsBox.current?.alert.id).not.toBe("c1");

    releaseSecondRoute(ok([]));
    await flush();
  });
});

describe("useNavIncidents production call sites", () => {
  const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../../../../..");
  const ROOTS = ["apps/web/src", "integrations"];
  const SOURCE_SUFFIXES = [".ts", ".tsx", ".js", ".jsx"];
  const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".next", ".turbo", "coverage"]);

  /** Blank out comments and string/template literals so only real code is matched. */
  function codeOnly(source: string): string {
    const out: string[] = [];
    let i = 0;
    while (i < source.length) {
      const c = source.charAt(i);
      const next = source[i + 1];
      if (c === "/" && next === "/") {
        while (i < source.length && source[i] !== "\n") {
          out.push(" ");
          i++;
        }
        continue;
      }
      if (c === "/" && next === "*") {
        while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
          out.push(source[i] === "\n" ? "\n" : " ");
          i++;
        }
        out.push(" ", " ");
        i += 2;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        out.push(" ");
        i++;
        while (i < source.length && source[i] !== c) {
          if (source[i] === "\\") {
            out.push(" ");
            i++;
          }
          out.push(source[i] === "\n" ? "\n" : " ");
          i++;
        }
        out.push(" ");
        i++;
        continue;
      }
      out.push(c);
      i++;
    }
    return out.join("");
  }

  function productionSources(dir: string, found: string[]): string[] {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        if (SKIP_DIRS.has(entry) || entry.includes("test")) continue;
        productionSources(path, found);
        continue;
      }
      if (entry.includes("test")) continue;
      if (!SOURCE_SUFFIXES.some((s) => entry.endsWith(s))) continue;
      found.push(path);
    }
    return found;
  }

  const files = ROOTS.flatMap((root) => productionSources(join(REPO_ROOT, root), []));
  // A declaration is not a call: the web SDK host declares its own
  // `useNavIncidents`, which only reads the provider's context.
  const calling = files
    .filter((path) =>
      /(?<!\bfunction\s+)\buseNavIncidents\(/.test(codeOnly(readFileSync(path, "utf8"))),
    )
    .map((path) => relative(REPO_ROOT, path).split(sep).join("/"))
    .sort();

  it("calls useNavIncidents() only from the nav-incident provider", () => {
    expect(calling).toEqual(["apps/web/src/components/navigation/NavIncidentsProvider.tsx"]);
  });
});
