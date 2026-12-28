import {
  encodeJourneyIntent,
  type LngLat,
  type NavRecording,
  type Route,
  STORAGE_KEYS,
  useNavigationStore,
} from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useNavRecordingStore } from "../navRecordingStore";
import { useNavSimStore } from "../navSimStore";
import { stopSharingArrival } from "./arrivalShare";
import { type GroundTripInput, groundPackage } from "./groundPackage";
import { PageTripChannel } from "./pageTripChannel";
import { replayTrip } from "./replayTrip";
import { offerOf, readSavedTrip, type SavedTrip } from "./tripCheckpoint";
import { TripCommands } from "./tripCommands";
import { endTrip, showTrip } from "./tripSnapshots";

const kept = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../idbStore", () => ({
  idbGet: async (key: string) => structuredClone(kept.get(key)),
  idbSet: async (key: string, value: unknown) => void kept.set(key, structuredClone(value)),
  idbDelete: async (key: string) => void kept.delete(key),
}));

/** Along a meridian, where a thousandth of a degree is about 111 metres. */
const at = (thousandths: number, east = 0): LngLat => [8.6 + east / 1000, 50 + thousandths / 1000];
const METERS = 111.19;

/** North for two kilometres, then to the right. */
function road(from: number, to: number, name: string): Route {
  const geometry = Array.from({ length: to - from + 1 }, (_, i) => at(from + i));
  const turn = [at(to), at(to, 5)];
  const length = (to - from) * METERS;
  return {
    mode: "driving",
    distance: length + 357,
    duration: 200,
    summary: name,
    geometry: [...geometry, at(to, 5)],
    steps: [
      {
        distance: length,
        duration: 150,
        instruction: "Head north",
        name,
        maneuver: { type: "depart", location: at(from) },
        coordinates: geometry,
      },
      {
        distance: 357,
        duration: 50,
        instruction: "Turn right onto Side Street",
        name: "Side Street",
        maneuver: { type: "turn", modifier: "right", location: at(to) },
        coordinates: turn,
      },
      {
        distance: 0,
        duration: 0,
        instruction: "You have arrived",
        name: "",
        maneuver: { type: "arrive", location: at(to, 5) },
        coordinates: [at(to, 5)],
      },
    ],
  } as unknown as Route;
}

function tripTo(route: Route): GroundTripInput {
  const start = route.geometry[0] as LngLat;
  const end = route.geometry.at(-1) as LngLat;
  return {
    route,
    mode: "driving",
    journey:
      encodeJourneyIntent({
        mode: "driving",
        waypoints: [
          { coords: start, label: "Home" },
          { coords: end, label: "Work" },
        ],
      }) ?? undefined,
    destinationWaypoints: [start, end],
    routeSelectionIntent: "automatic",
    routeOptions: {
      avoidHighways: false,
      avoidTolls: false,
      avoidFerries: false,
      avoidClosures: false,
    },
    locale: "en",
    units: "metric",
  };
}

const spoken: string[] = [];
const asked: URL[] = [];
const requests: Request[] = [];
let answers: Record<string, unknown> = {};

/** A page of its own, with nothing but what the browser kept from the one before. */
function openPage() {
  useNavigationStore.getState().clearTrip();
  const trip = new PageTripChannel({
    show: (snapshot) => showTrip(snapshot, () => void commands.requestSnapshot()),
    ended: endTrip,
  });
  const commands = new TripCommands(trip, () => useNavigationStore.getState().tripSessionId);
  const start = async (route: Route) => {
    const built = groundPackage(tripTo(route));
    if (!built.ok) throw new Error(built.code);
    await commands.start(built.startPackage, { prepared: () => trip.belongsTo("me") });
  };
  /** Drives north at 20 m/s, a position a second. */
  const drive = async (from: number, seconds: number, east = 0) => {
    for (let i = 0; i < seconds; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      void trip.locate({
        coords: at(from + (i * 20) / METERS, east),
        accuracy: 5,
        heading: 0,
        speed: 20,
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  return { trip, commands, start, drive };
}

const shown = () => useNavigationStore.getState();

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  kept.clear();
  spoken.length = 0;
  asked.length = 0;
  requests.length = 0;
  answers = {};
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      constructor(readonly text: string) {}
    },
  );
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [],
    addEventListener: () => {},
    cancel: () => {},
    speak: ({ text }: { text: string }) => spoken.push(text),
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(
      input instanceof Request ? input : new URL(input, "http://x"),
      init,
    );
    const url = new URL(request.url);
    asked.push(url);
    requests.push(request);
    const answer = Object.entries(answers).find(([path]) => url.pathname.endsWith(path))?.[1];
    return answer === undefined ? new Response("{}", { status: 503 }) : Response.json(answer);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a trip that the page guides itself", () => {
  it("shows the way, speaks and ends", async () => {
    const page = openPage();
    const route = road(0, 20, "Main Street");
    await page.start(route);
    expect(shown()).toMatchObject({ kind: "ground", status: "navigating", routes: [{}] });
    expect(shown().route).toEqual(route);
    const { route: first } = shown();

    await page.drive(0, 10);
    expect(shown().progress?.alongMeters).toBeGreaterThan(150);
    expect(shown().route).toBe(first);
    await page.drive(16, 30);
    expect(spoken.some((text) => text.includes("Side Street"))).toBe(true);

    await page.commands.stop();
    expect(kept.size).toBe(0);
  });

  it("shows and keeps nothing of a trip that was prepared and not started", async () => {
    const page = openPage();
    const built = groundPackage(tripTo(road(0, 20, "Main Street")));
    if (!built.ok) throw new Error(built.code);
    const start = page.commands.start(built.startPackage, {
      prepared: async () => {
        await page.commands.requestSnapshot();
        throw new Error("the page has changed its mind");
      },
    });
    await expect(start).rejects.toThrow();
    await page.commands.requestSnapshot();
    expect(shown().tripSessionId).toBeNull();
    expect(kept.size).toBe(0);

    await page.start(road(0, 20, "Second Street"));
    expect(shown().route?.summary).toBe("Second Street");
  });

  it("goes on when a screen that shows it fails", async () => {
    const failures: unknown[] = [];
    // The browser reports what a microtask throws and nothing else notices.
    vi.stubGlobal("queueMicrotask", (task: () => void) => {
      try {
        task();
      } catch (error) {
        failures.push(error);
      }
    });
    const page = openPage();
    const unsubscribe = useNavigationStore.subscribe(() => {
      throw new Error("a broken screen");
    });
    await page.start(road(0, 20, "Main Street"));
    await page.drive(0, 5);
    unsubscribe();
    expect(failures).not.toHaveLength(0);
    await page.drive(3, 5);
    expect(shown()).toMatchObject({ status: "navigating" });
    expect(shown().progress?.alongMeters).toBeGreaterThan(150);
  });

  describe("sharing the arrival", () => {
    const link = { token: "the-token-that-reads-1", ownerId: "me" };
    const sharing = { publishKey: "the-key-that-writes-1", ...link };
    const start = { action: "start", sharing } as const;
    const told = () => requests.filter(({ url }) => url.endsWith("/api/shares/trips/progress"));

    it("tells the server where the trip is without the account's cookies, and that it has ended", async () => {
      answers = { "/progress": { ok: true } };
      const page = openPage();
      await page.start(road(0, 20, "Main Street"));
      await page.drive(0, 2);
      await page.commands.share(start);
      await page.drive(1, 25);
      expect(shown().sharing).toEqual(link);
      expect(JSON.stringify(shown())).not.toContain(sharing.publishKey);
      await page.commands.stop();
      await vi.advanceTimersByTimeAsync(0);
      const updates = await Promise.all(told().map((request) => request.json()));
      expect(updates.map(({ progress }) => progress.status)).toEqual(["active", "active", "ended"]);
      expect(told().map(({ credentials }) => credentials)).toEqual(["omit", "omit", "omit"]);
    });

    it("tells nothing more once it was stopped without the server, also after a reload", async () => {
      answers = { "/progress": { ok: true } };
      const before = openPage();
      await before.start(road(0, 20, "Main Street"));
      await before.drive(0, 2);
      await before.commands.share(start);
      const { tripSessionId } = shown();
      answers = {};
      await expect(stopSharingArrival(before.commands, link)).resolves.toBe("unconfirmed");
      expect(shown().sharing).toBeNull();
      const updates = await Promise.all(told().map((request) => request.json()));
      expect(updates.map(({ progress }) => progress.status)).toEqual(["active", "ended"]);

      answers = { "/progress": { ok: true } };
      const after = openPage();
      expect(JSON.stringify([...kept.values()])).not.toContain(sharing.publishKey);
      const saved = await readSavedTrip();
      if (!saved) throw new Error("no trip");
      expect(offerOf(saved)).toMatchObject({ sessionId: tripSessionId, shared: false });
      await after.trip.resume(saved.session, () => true);
      await after.drive(1, 25);
      expect(shown()).toMatchObject({ tripSessionId, status: "navigating" });
      expect(told()).toHaveLength(2);
    });

    it("shares neither a simulated nor a replayed trip", async () => {
      const page = openPage();
      await page.start(road(0, 20, "Main Street"));
      useNavSimStore.setState({ enabled: true });
      await expect(page.commands.share(start)).rejects.toThrow();
      useNavSimStore.setState({ enabled: false });
      useNavRecordingStore.setState({ replay: new AbortController() });
      await expect(page.commands.share(start)).rejects.toThrow();
      useNavRecordingStore.setState({ replay: null });
      expect(shown().sharing).toBeNull();
      expect(told()).toEqual([]);
    });
  });

  it("finds another way for a driver who left the route", async () => {
    const page = openPage();
    const detour = road(5, 20, "Detour Road");
    detour.geometry = detour.geometry.map(([lng, lat]) => [lng + 0.002, lat]);
    answers = {
      "/directions": { routes: [detour], activeRouteIndex: 0, waypoints: [], provider: "osrm" },
    };
    await page.start(road(0, 20, "Main Street"));
    await page.drive(0, 4);
    await page.drive(4, 12, 2);
    const request = asked.find(({ pathname }) => pathname.endsWith("/directions"));
    // The driver goes on ahead instead of turning round.
    expect(request?.searchParams.get("heading")).toBe("0");
    expect(spoken).toContain("You are off the route");
    expect(shown()).toMatchObject({ status: "navigating", route: { summary: "Detour Road" } });
  });

  it("drives a recording again and asks for no route on the way", async () => {
    const page = openPage();
    const fixes = Array.from({ length: 12 }, (_, i) => ({
      // From the sixth fix on, on the road that the recorded reroute led to.
      coords: at((i * 20) / METERS, i < 6 ? 0 : 2),
      accuracy: 5,
      heading: 0,
      speed: 20,
      timestampMs: 1_000 * i,
    }));
    const second = road(0, 20, "Second Street");
    second.geometry = second.geometry.map(([lng, lat]) => [lng + 0.002, lat]);
    const recording: NavRecording = {
      version: 1,
      startedAtMs: 0,
      mode: "driving",
      route: road(0, 20, "Main Street"),
      reroutes: [{ afterFixCount: 6, route: second }],
      fixes,
    };
    const replay = replayTrip(recording, page.commands, page.trip);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shown()).toMatchObject({ status: "navigating", route: { summary: "Main Street" } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shown()).toMatchObject({ offRoute: false, route: { summary: "Second Street" } });
    expect(shown().progress?.alongMeters).toBeGreaterThan(150);

    await vi.advanceTimersByTimeAsync(2_000);
    await replay;
    expect(shown().status).toBe("idle");
    expect(asked.some(({ pathname }) => pathname.endsWith("/directions"))).toBe(false);
  });

  describe("replaying a recording", () => {
    const recordingTo = (thousandths: number[], pauseMs = 1_000): NavRecording => ({
      version: 1,
      startedAtMs: 0,
      mode: "driving",
      route: road(0, 20, "Main Street"),
      reroutes: [],
      fixes: thousandths.map((along, i) => ({
        coords: along > 20 ? at(20, along - 20) : at(along),
        accuracy: 5,
        heading: along > 20 ? 90 : 0,
        speed: 20,
        timestampMs: pauseMs * i,
      })),
    });

    it("leaves the trip under way alone when one of its routes cannot be followed", async () => {
      const page = openPage();
      await page.start(road(0, 20, "Second Street"));
      const recording: NavRecording = {
        ...recordingTo([0, 1, 2]),
        reroutes: [{ afterFixCount: 1, route: { ...road(1, 20, "On foot"), mode: "walking" } }],
      };
      await expect(replayTrip(recording, page.commands, page.trip)).rejects.toThrow();
      expect(shown()).toMatchObject({
        status: "navigating",
        route: { summary: "Second Street" },
      });
    });

    it("leaves an arrival with the last position on the screen", async () => {
      const page = openPage();
      const way = [0, 5, 10, 15, 19.5, 20, 22, 24, 25, 25];
      const replay = replayTrip(recordingTo(way, 5_000), page.commands, page.trip);
      await vi.advanceTimersByTimeAsync(60_000);
      await replay;
      expect(shown().status).toBe("arrived");
      expect(useNavRecordingStore.getState().replay).toBeNull();
    });

    it("ends its trip at once when it is stopped, before the page takes over", async () => {
      const page = openPage();
      const replay = replayTrip(recordingTo([0, 1, 2], 9_000), page.commands, page.trip);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown().status).toBe("navigating");
      const during: unknown[] = [];
      onTestFinished(
        useNavRecordingStore.subscribe(({ replay }) => during.push(replay && shown().status)),
      );
      useNavRecordingStore.getState().replay?.abort();
      await vi.advanceTimersByTimeAsync(0);
      await replay;
      expect(shown().status).toBe("idle");
      expect(during).toEqual([null]);
    });

    it("keeps a recorded track from the server", async () => {
      const page = openPage();
      const recording = { ...recordingTo([0, 1, 2]), followsTrack: true };
      const replay = replayTrip(recording, page.commands, page.trip);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown()).toMatchObject({ status: "navigating", followsTrack: true });
      await vi.advanceTimersByTimeAsync(5_000);
      await replay;
      expect(asked).toEqual([]);
    });

    it("is over as soon as the traveller ends its trip", async () => {
      const page = openPage();
      const replay = replayTrip(recordingTo([0, 1, 2], 9_000), page.commands, page.trip);
      await vi.advanceTimersByTimeAsync(1_000);
      await page.commands.stop();
      endTrip(shown().tripSessionId ?? "");
      await vi.advanceTimersByTimeAsync(0);
      expect(useNavRecordingStore.getState().replay).toBeNull();
      await replay;
    });

    it("leaves the trip under way alone when the recording cannot be replayed", async () => {
      const page = openPage();
      await page.start(road(0, 20, "Main Street"));
      const { tripSessionId } = shown();
      const broken = { ...road(0, 20, "Nowhere"), geometry: [at(0), at(0)], distance: Number.NaN };
      const recording = {
        ...recordingTo([0, 1, 2]),
        reroutes: [{ afterFixCount: 1, route: broken }],
      };
      await expect(replayTrip(recording, page.commands, page.trip)).rejects.toThrow();
      expect(shown()).toMatchObject({ tripSessionId, status: "navigating" });
      expect(useNavRecordingStore.getState().replay).toBeNull();
    });

    it("does not guess on between two recorded positions", async () => {
      const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      onTestFinished(() => visible.mockRestore());
      const page = openPage();
      const replay = replayTrip(recordingTo([0, 2, 4, 6], 6_000), page.commands, page.trip);
      await vi.advanceTimersByTimeAsync(6_100);
      const { alongMeters } = shown().progress ?? {};
      await vi.advanceTimersByTimeAsync(5_000);
      expect(shown()).toMatchObject({ coasting: false, progress: { alongMeters } });
      useNavRecordingStore.getState().replay?.abort();
      await vi.advanceTimersByTimeAsync(0);
      await replay;
    });

    it("ends its trip when it is stopped just before a recorded reroute", async () => {
      const page = openPage();
      const reroutes = [{ afterFixCount: 1, route: road(0, 20, "Second Street") }];
      const recording = { ...recordingTo([0, 1, 2], 9_000), reroutes };
      const replay = replayTrip(recording, page.commands, page.trip);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown().status).toBe("navigating");
      useNavRecordingStore.getState().replay?.abort();
      await vi.advanceTimersByTimeAsync(0);
      await replay;
      expect(shown().status).toBe("idle");
    });
  });

  it("goes on after the page was loaded anew", async () => {
    const before = openPage();
    await before.start(road(0, 20, "Main Street"));
    await before.drive(0, 40);
    const { tripSessionId } = shown();

    const after = openPage();
    const saved = await readSavedTrip();
    expect(saved).toMatchObject({ ownerId: "me", session: { sessionId: tripSessionId } });
    if (!saved) return;
    await after.trip.resume(saved.session, () => false);
    expect(shown().tripSessionId).toBeNull();
    // Muted since, in a page that knew nothing of the trip.
    shown().toggleVoice();
    onTestFinished(() => shown().toggleVoice());
    await after.trip.resume(saved.session, () => true);
    expect(shown()).toMatchObject({ tripSessionId, status: "navigating" });
    spoken.length = 0;
    const { alongMeters = 0 } = shown().progress ?? {};
    expect(alongMeters).toBeGreaterThan(200);

    await after.drive(8, 5);
    expect(shown().progress?.alongMeters).toBeGreaterThan(alongMeters);
    await after.drive(9, 60);
    expect(spoken).toEqual([]);
    await expect(readSavedTrip()).resolves.toMatchObject({ ownerId: "me" });
  });

  it("neither says nor shows the way to set off again after a reload", async () => {
    // An answer about the road ahead would keep the trip at once too.
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const drive = async (page: ReturnType<typeof openPage>, meters: number, speed: number) => {
      await vi.advanceTimersByTimeAsync(1_000);
      const fix = { coords: at(meters / METERS), accuracy: 5, heading: null, speed };
      await page.trip.locate({ ...fix, timestampMs: Date.now() });
    };
    const reload = async () => {
      const page = openPage();
      const saved = kept.get(STORAGE_KEYS.navigationSession.key) as SavedTrip;
      await page.trip.resume(saved.session, () => true);
      return page;
    };
    const before = openPage();
    await before.start(road(0, 20, "Main Street"));
    await drive(before, 0, 0);
    expect(spoken).toEqual(["Head north"]);

    const standing = await reload();
    await drive(standing, 0, 0);
    expect(shown().progress).toMatchObject({ atStart: true });
    await drive(standing, 6, 3);
    await drive(standing, 6, 0);
    await drive(await reload(), 6, 0);
    expect(shown().progress).toMatchObject({ atStart: false });
    expect(spoken).toEqual(["Head north"]);
  });

  it.each([
    ["online", true],
    ["offline", false],
  ])("goes on %s without what was offered and reported before the break", async (_, onLine) => {
    const before = openPage();
    await before.start(road(0, 20, "Main Street"));
    await before.drive(0, 5);

    vi.stubGlobal("navigator", { onLine });
    const saved = kept.get(STORAGE_KEYS.navigationSession.key) as SavedTrip;
    const faster = groundPackage(tripTo(road(0, 20, "Bypass")));
    if (!faster.ok || saved.session.kind !== "ground") throw new Error("no trip");
    const { startPackage } = saved.session.payload;
    startPackage.offer = {
      offerId: "o1",
      startPackage: faster.startPackage,
      savedSeconds: 120,
      divergesAtMeters: 2_000,
    };
    startPackage.hazards = {
      incidents: [{ id: "i1", type: "traffic_incident", coord: at(8), alongMeters: 900 }],
      incidentsComplete: true,
      incidentsMissing: false,
      alerts: [],
    };
    const after = openPage();
    const seen: unknown[] = [];
    onTestFinished(
      useNavigationStore.subscribe(({ tripSessionId, routeOffer, routeIncidents, connectivity }) =>
        seen.push(tripSessionId && [routeOffer, routeIncidents, connectivity === "offline"]),
      ),
    );
    await after.trip.resume(saved.session, () => true);
    expect(shown()).toMatchObject({ status: "navigating" });
    // From the first moment on, not only once the connection has been checked.
    expect(seen.find(Boolean)).toEqual([null, [], !onLine]);
  });
});
