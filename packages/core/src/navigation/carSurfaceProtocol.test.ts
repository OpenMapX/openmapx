import { describe, expect, it } from "vitest";
import { parseCarSurfaceMessage } from "./carSurfaceProtocol";
import { MAX_MESSAGE_BYTES, MAX_TOTAL_COORDINATES, MOBILE_PROTOCOL_MAX } from "./mobileProtocol";

const parse = (v: unknown) => parseCarSurfaceMessage(JSON.stringify(v));
describe("car surface protocol", () => {
  it.each([
    { type: "car-ready" },
    { type: "car-ready", previewCredits: true },
    { type: "car-map-state", following: true },
    { type: "car-error", code: "webgl-lost" },
    { type: "car-hello", locale: "de", units: "imperial", dark: true },
    {
      type: "car-viewport",
      width: 800,
      height: 240,
      stable: { top: 10, right: 20, bottom: 30, left: 40 },
      visible: { top: 0, right: 0, bottom: 0, left: 0 },
      dark: false,
    },
    { type: "car-preview", routes: [] },
    {
      type: "car-preview",
      planId: "a",
      routes: [
        {
          contributors: [],
          coordinates: [
            [13, 52],
            [14, 53],
          ],
        },
      ],
      selected: 0,
    },
    { type: "car-camera", action: "pan", dx: 12, dy: -40 },
    { type: "car-camera", action: "fling", vx: 20, vy: 30 },
    { type: "car-camera", action: "zoom", factor: 2, x: 40, y: 50 },
    { type: "car-camera", action: "recenter" },
    {
      type: "car-snapshot",
      message: {
        protocolVersion: MOBILE_PROTOCOL_MAX,
        type: "session.stopped",
        messageId: "m",
        channelNonce: "c",
        sentAtMs: 0,
        payload: { sessionId: "s", revision: 2, finalStatus: "stopped" },
      },
    },
  ])("accepts $type", (message) => expect(parse({ v: 1, ...message }).ok).toBe(true));
  it.each([
    { v: 2, type: "car-ready" },
    { v: 1, type: "car-ready", extra: true },
    { v: 1, type: "car-camera", action: "zoom", factor: 0 },
    {
      v: 1,
      type: "car-preview",
      planId: "a",
      routes: [
        {
          contributors: [],
          coordinates: [
            [13, 52],
            [14, 53],
          ],
        },
      ],
      selected: 1,
    },
    {
      v: 1,
      type: "car-preview",
      planId: "a",
      routes: [
        {
          contributors: [],
          coordinates: [
            [181, 52],
            [14, 53],
          ],
        },
      ],
      selected: 0,
    },
    { v: 1, type: "car-snapshot", message: { type: "auth.result" } },
  ])("rejects malformed input", (message) => expect(parse(message).ok).toBe(false));
  it("rejects invalid JSON and byte overflow before decoding", () => {
    expect(parseCarSurfaceMessage("{").ok).toBe(false);
    expect(parseCarSurfaceMessage(" ".repeat(MAX_MESSAGE_BYTES + 1))).toEqual({
      ok: false,
      error: { code: "payload-too-large" },
    });
  });
  it("bounds aggregate preview coordinates", () => {
    expect(
      parse({
        v: 1,
        type: "car-preview",
        selected: 0,
        planId: "a",
        routes: [
          {
            contributors: [],
            coordinates: Array.from({ length: MAX_TOTAL_COORDINATES }, () => [0, 0]),
          },
          {
            contributors: [],
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        ],
      }).ok,
    ).toBe(false);
  });
  it("reuses snapshot aggregate limits", () => {
    expect(
      parse({
        v: 1,
        type: "car-snapshot",
        message: {
          protocolVersion: MOBILE_PROTOCOL_MAX,
          type: "snapshot.update",
          messageId: "m",
          channelNonce: "c",
          sentAtMs: 0,
          payload: {
            snapshot: {
              type: "full",
              kind: "ground",
              sessionId: "s",
              revision: 1,
              routeId: "f",
              route: { geometry: Array.from({ length: MAX_TOTAL_COORDINATES + 1 }, () => [0, 0]) },
            },
          },
        },
      }),
    ).toEqual({ ok: false, error: { code: "too-many-coordinates" } });
  });
});

describe("credited car preview", () => {
  const coordinates = [
    [0, 0],
    [0, 1],
    [0, 2],
  ];
  const candidate = { coordinates, contributors: [] };
  const message = { v: 1, type: "car-preview", planId: "p1", routes: [candidate], selected: 0 };
  const probe = {
    v: 1,
    type: "car-credit-probe",
    documentGeneration: 2,
    probeId: 7,
    planId: "p1",
    selected: 0,
    viewportRevision: 4,
  };
  const status = { ...probe, type: "car-credit-status", creditRevision: 9, fits: true };
  it("accepts explicit empty evidence and rejects coordinate-only replacements, uncovered edges and payload smuggling", () => {
    expect(parse(message).ok).toBe(true);
    expect(
      parse({ ...message, routes: [{ coordinates, fieldContributors: { geometry: [] } }] }).ok,
    ).toBe(true);
    expect(parse({ ...message, routes: [{ coordinates }] }).ok).toBe(false);
    expect(parse({ ...message, planId: undefined }).ok).toBe(false);
    for (const extra of [
      { tripSecret: "secret" },
      { geometryContributors: [{ startIndex: 1, endIndex: 2, contributors: [] }] },
      { geometryContributors: [{ startIndex: 0, endIndex: 3, contributors: [] }] },
      { fieldContributors: { geometry: [{}] } },
      { fieldContributors: { duration: [] } },
    ])
      expect(parse({ ...message, routes: [{ ...candidate, ...extra }] }).ok).toBe(false);
    expect(parse({ ...message, routes: [], selected: undefined }).ok).toBe(false);
  });
  it("accepts nine routes and exactly 100000 coordinates", () => {
    expect(parse({ ...message, routes: Array(9).fill(candidate), selected: 8 }).ok).toBe(true);
    expect(parse({ ...message, routes: Array(10).fill(candidate) }).ok).toBe(false);
    expect(
      parse({ ...message, routes: [{ ...candidate, coordinates: Array(100000).fill([0, 0]) }] }).ok,
    ).toBe(true);
  });
  it("limits the entire UTF-8 envelope, including multibyte notices", () => {
    const credit = { sourceId: "x", name: "Provider", notes: "" };
    const value = {
      ...message,
      routes: [{ ...candidate, contributors: [credit] }],
    };
    const n = MAX_MESSAGE_BYTES - JSON.stringify(value).length;
    credit.notes = "ü".repeat(Math.floor(n / 2)) + "a".repeat(n % 2);
    expect(parse(value).ok).toBe(true);
    credit.notes += "a";
    expect(parse(value)).toMatchObject({ ok: false, error: { code: "payload-too-large" } });
  });
  it("requires a complete correlated fit decision within 4096 characters", () => {
    expect(parse(probe).ok).toBe(true);
    expect(parse(status).ok).toBe(true);
    expect(parse({ ...status, fits: false }).ok).toBe(true);
    for (const change of [
      { fits: 1 },
      { planId: "" },
      { selected: 9 },
      { viewportRevision: -1 },
      { documentGeneration: "2" },
      { creditRevision: undefined },
      { probeId: 0 },
      { extra: true },
    ])
      expect(parse({ ...status, ...change }).ok).toBe(false);
    expect(parseCarSurfaceMessage(JSON.stringify(status).padEnd(4097)).ok).toBe(false);
  });
});

it("retains every literal destination once and refuses mandatory interactive links on a static projection", async () => {
  const { carCreditText } = await import("../attribution/carCredits");
  const { buildAttributionPresentation } = await import("../attribution/attribution");
  const receipt = {
    sourceId: "x",
    name: "Agency",
    url: "https://example.com/",
    licensing: {
      version: 1 as const,
      bindings: [
        {
          scope: "data" as const,
          subject: "Routes",
          license: { kind: "spdx" as const, expression: "CC0-1.0" },
        },
      ],
    },
  };
  const entry = buildAttributionPresentation(receipt, "map");
  const text = carCreditText([entry], ["https://example.com/", "https://logo.example/"]);
  expect(text).toContain("Agency");
  for (const extra of [
    { notes: "Provide a link back to our website" },
    { attributionText: "Verlinkung der Originalseite nötig" },
    { licensing: undefined },
  ]) {
    expect(
      carCreditText([buildAttributionPresentation({ ...receipt, ...extra }, "map")]),
    ).toBeNull();
  }
  expect(text?.split("https://example.com/")).toHaveLength(2);
  expect(text).toContain("https://logo.example/");
  expect(
    carCreditText([{ ...entry, detail: { ...receipt, notes: "A clickable link is required" } }]),
  ).toBeNull();
});

it("keeps the name and URL for the reviewed OpenFreeMap product on static car displays", async () => {
  const { carCreditText, OPENFREEMAP_ATTRIBUTION } = await import("../attribution/carCredits");
  const { buildAttributionPresentation } = await import("../attribution/attribution");
  const entry = buildAttributionPresentation(OPENFREEMAP_ATTRIBUTION, "map");
  expect(entry.visibleHtml).toBe("");
  expect(carCreditText([entry])).toBe("OpenFreeMap (https://openfreemap.org/)");
  expect(
    carCreditText([
      buildAttributionPresentation(
        { ...OPENFREEMAP_ATTRIBUTION, notes: "An additional obligation" },
        "map",
      ),
    ]),
  ).toBeNull();
});
