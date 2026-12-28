import { assert, describe, expect, it } from "vitest";
import {
  AUTH_PURPOSES,
  MAX_MESSAGE_BYTES,
  MAX_TOTAL_COORDINATES,
  MAX_TOTAL_STEPS,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
  NATIVE_TO_WEB_TYPES,
  nativeToWebSchema,
  negotiateMobileProtocol,
  parseMobileBridgeMessage,
  WEB_TO_NATIVE_TYPES,
  webToNativeSchema,
} from "./mobileProtocol";
import { MAX_SAVED_FILE_BYTES } from "./nativeFile";

/** The first item, failing the test when there is none. */
function first<T>(items: readonly T[]): T {
  const [item] = items;
  assert.isDefined(item);
  return item;
}

const NONCE = "channel-nonce-abc";
const NOW = 1_700_000_000_000;

function line(index: number): [number, number] {
  return [8.6 + index / 100_000, 50.1 + index / 100_000];
}

function route(coordinates = 4, steps = 2) {
  return {
    distance: 1200,
    duration: 300,
    geometry: Array.from({ length: coordinates }, (_, i) => line(i)),
    steps: Array.from({ length: steps }, () => ({ instruction: "Turn right", distance: 100 })),
    mode: "driving",
  };
}

function groundPackage() {
  return {
    kind: "ground",
    route: route(),
    alternatives: [],
    mode: "driving",
    destinationWaypoints: [line(0), line(3)],
    routeSelectionIntent: "automatic",
    routeOptions: {},
    locale: "en",
    units: "metric",
    settings: {
      voiceEnabled: true,
      keepScreenOn: true,
      voiceTiming: "normal",
      speedCameraAlerts: true,
      incidentAlerts: true,
      avoidIncidents: true,
      fasterRoutes: true,
    },
  };
}

function transitPackage() {
  return {
    kind: "transit",
    itinerary: { legs: [] },
    captures: [
      {
        legIndex: 0,
        tripId: "trip-1",
        capturedAtMs: NOW,
        status: "captured",
        stops: [{ stopId: "s1", name: "Hauptbahnhof", lat: 50.1, lng: 8.6 }],
      },
    ],
    locale: "de",
    units: "metric",
    settings: { voiceEnabled: true, keepScreenOn: false },
    itineraryFingerprint: "fp-1",
  };
}

function message(overrides: Record<string, unknown> = {}) {
  return {
    protocolVersion: MOBILE_PROTOCOL_MAX,
    type: "session.prepare",
    messageId: "m-1",
    channelNonce: NONCE,
    sentAtMs: NOW,
    payload: { startPackage: groundPackage() },
    ...overrides,
  };
}

const parse = (value: unknown, options = {}) =>
  parseMobileBridgeMessage(JSON.stringify(value), { expectedNonce: NONCE, nowMs: NOW, ...options });

/** Narrows the discriminated result so a failing case can assert its code. */
const errorCodeOf = (result: ReturnType<typeof parse>) =>
  result.ok ? undefined : result.error.code;

describe("voice contract", () => {
  it.each([
    ["voice.probe", {}],
    ["voice.availability", { forMessageId: "probe-1", available: true }],
    ["voice.start", { requestId: "r", locale: "de-DE" }],
    ["voice.stop", { requestId: "r" }],
    ["voice.cancel", { requestId: "r" }],
    ...["listening", "partial", "final", "ended", "error"].map(
      (state): [string, Record<string, unknown>] => ["voice.event", { requestId: "r", state }],
    ),
  ])("round trips %s", (type, payload) => {
    const input = message({ type, payload });
    expect(parse(input)).toEqual({ ok: true, message: input });
    // What a newer sender adds never gets further than this.
    expect(parse(message({ type, payload: { ...payload, extra: true } }))).toEqual({
      ok: true,
      message: input,
    });
  });

  it("declares probe directions and requires a bounded correlation id and boolean answer", () => {
    expect(WEB_TO_NATIVE_TYPES).toContain("voice.probe");
    expect(NATIVE_TO_WEB_TYPES).toContain("voice.availability");
    expect(NATIVE_TO_WEB_TYPES).not.toContain("voice.probe");
    expect(WEB_TO_NATIVE_TYPES).not.toContain("voice.availability");
    for (const payload of [
      { available: true },
      { forMessageId: "", available: true },
      { forMessageId: "r".repeat(129), available: true },
      { forMessageId: "r", available: "true" },
    ])
      expect(parse(message({ type: "voice.availability", payload })).ok).toBe(false);
  });

  it("bounds ids, locales and transcripts", () => {
    for (const requestId of ["", "r".repeat(129)]) {
      expect(parse(message({ type: "voice.stop", payload: { requestId } })).ok).toBe(false);
    }
    for (const locale of ["", "d", "de_DE", "de-", "abcd-DE", `de-${"a".repeat(33)}`]) {
      expect(parse(message({ type: "voice.start", payload: { requestId: "r", locale } })).ok).toBe(
        false,
      );
    }
    for (const state of ["partial", "final"]) {
      expect(
        parse(
          message({
            type: "voice.event",
            payload: { requestId: "r", state, text: "a".repeat(512) },
          }),
        ).ok,
      ).toBe(true);
      expect(
        parse(
          message({
            type: "voice.event",
            payload: { requestId: "r", state, text: "a".repeat(513) },
          }),
        ).ok,
      ).toBe(false);
    }
    for (const state of ["listening", "ended", "error"]) {
      expect(
        parse(message({ type: "voice.event", payload: { requestId: "r", state, text: "hi" } })).ok,
      ).toBe(false);
    }
    expect(
      parse(
        message({
          type: "voice.event",
          payload: { requestId: "r", state: "error", error: "network" },
        }),
      ).ok,
    ).toBe(false);
  });
  it("accepts exact id and locale bounds and the closed error vocabulary", () => {
    expect(
      parse(
        message({ type: "voice.start", payload: { requestId: "r", locale: "de-DE-u-nu-latn" } }),
      ).ok,
    ).toBe(true);
    expect(
      parse(
        message({
          type: "voice.start",
          payload: {
            requestId: "r".repeat(128),
            locale: "de-abcdefgh-abcdefgh-abcdefgh-abcde",
          },
        }),
      ).ok,
    ).toBe(true);
    expect(
      parse(
        message({
          type: "voice.start",
          payload: {
            requestId: "r",
            locale: "de-abcdefgh-abcdefgh-abcdefgh-abcdef",
          },
        }),
      ).ok,
    ).toBe(false);
    for (const error of [
      "not-allowed",
      "language-not-supported",
      "no-speech",
      "audio-capture",
      "busy",
      "unavailable",
      "aborted",
      "generic",
    ]) {
      expect(
        parse(message({ type: "voice.event", payload: { requestId: "r", state: "error", error } }))
          .ok,
      ).toBe(true);
    }
  });
});

describe("negotiateMobileProtocol", () => {
  it.each([
    [{ min: 3, max: 3 }, { min: 3, max: 3 }, 3],
    [{ min: 3, max: 3 }, { min: MOBILE_PROTOCOL_MIN, max: MOBILE_PROTOCOL_MAX }, null],
    [{ min: MOBILE_PROTOCOL_MIN, max: MOBILE_PROTOCOL_MAX }, { min: 3, max: 3 }, null],
    [{ min: 3, max: 4 }, { min: 4, max: 5 }, 4],
    [{ min: 3, max: 5 }, { min: 3, max: 4 }, 4],
    [{ min: 2, max: 2 }, { min: 3, max: 3 }, null],
    [{ min: 4, max: 5 }, { min: 2, max: 3 }, null],
  ] as const)("negotiates the highest overlap", (web, native, expected) => {
    expect(negotiateMobileProtocol(web, native)).toBe(expected);
  });

  it("declares a coherent supported range", () => {
    expect(MOBILE_PROTOCOL_MIN).toBeLessThanOrEqual(MOBILE_PROTOCOL_MAX);
    expect(
      negotiateMobileProtocol(
        { min: MOBILE_PROTOCOL_MIN, max: MOBILE_PROTOCOL_MAX },
        { min: MOBILE_PROTOCOL_MIN, max: MOBILE_PROTOCOL_MAX },
      ),
    ).toBe(MOBILE_PROTOCOL_MAX);
  });
});

describe("the command surface", () => {
  it("exposes no generic native invocation", () => {
    const all = [...WEB_TO_NATIVE_TYPES, ...NATIVE_TO_WEB_TYPES].join(" ");
    for (const forbidden of ["invoke", "eval", "exec", "fetch", "sql", "file", "speak", "notify"]) {
      expect(all).not.toContain(forbidden);
    }
  });

  it("accepts a valid transit preparation", () => {
    const result = parse(message({ payload: { startPackage: transitPackage() } }));
    expect(result.ok).toBe(true);
  });

  it("round-trips a ground package through JSON without losing shape", () => {
    const result = parse(message());
    if (!result.ok) throw new Error("expected success");
    const payload = result.message.payload as {
      startPackage: { kind: string; route: { geometry: unknown[] } };
    };
    expect(payload.startPackage.kind).toBe("ground");
    expect(payload.startPackage.route.geometry).toHaveLength(4);
  });
});

describe("rejection", () => {
  it("rejects the wrong channel nonce", () => {
    const result = parse(message({ channelNonce: "someone-elses-nonce" }));
    expect(result).toEqual({ ok: false, error: { code: "wrong-channel" } });
  });

  it("rejects an unknown message type", () => {
    expect(parse(message({ type: "session.destroyEverything" })).ok).toBe(false);
  });

  it("hands over no key it does not know, in the envelope or in a start package", () => {
    const startPackage = { ...groundPackage(), evalScript: "alert(1)" };
    expect(parse(message({ escalate: true, payload: { startPackage } }))).toEqual({
      ok: true,
      message: message(),
    });
  });

  it("rejects malformed JSON", () => {
    expect(parseMobileBridgeMessage("{not json", { expectedNonce: NONCE })).toEqual({
      ok: false,
      error: { code: "invalid-json" },
    });
  });

  it.each([
    ["stale", NOW - 10 * 60_000],
    ["future", NOW + 10 * 60_000],
  ])("rejects a %s timestamp", (_label, sentAtMs) => {
    expect(errorCodeOf(parse(message({ sentAtMs })))).toBe("timestamp-out-of-range");
  });

  it("accepts a timestamp inside the diagnostic window", () => {
    expect(parse(message({ sentAtMs: NOW - 60_000 })).ok).toBe(true);
  });

  it.each([
    ["latitude", [8.6, 91]],
    ["longitude", [181, 50.1]],
    ["non-finite", [Number.NaN, 50.1]],
  ])("rejects an invalid %s coordinate", (_label, coordinate) => {
    const bad = groundPackage();
    bad.route.geometry = [coordinate as [number, number], line(1)];
    expect(parse(message({ payload: { startPackage: bad } })).ok).toBe(false);
  });

  it("rejects a route with fewer than two geometry points", () => {
    const bad = groundPackage();
    bad.route.geometry = [line(0)];
    expect(parse(message({ payload: { startPackage: bad } })).ok).toBe(false);
  });

  it("rejects more than 512 legs", () => {
    const bad = groundPackage();
    (bad.route as { legs?: unknown[] }).legs = Array.from({ length: 513 }, () => ({}));
    const result = parse(message({ payload: { startPackage: bad } }));
    expect(result.ok).toBe(false);
  });

  it("rejects more than the aggregate step ceiling", () => {
    const bad = groundPackage();
    bad.route = route(4, MAX_TOTAL_STEPS + 1);
    expect(errorCodeOf(parse(message({ payload: { startPackage: bad } })))).toBe("too-many-steps");
  });

  it("rejects more than the aggregate coordinate ceiling", () => {
    const bad = groundPackage();
    bad.route = route(MAX_TOTAL_COORDINATES + 1, 1);
    expect(errorCodeOf(parse(message({ payload: { startPackage: bad } })))).toBe(
      "too-many-coordinates",
    );
  });

  it("rejects a message beyond the byte ceiling before parsing it", () => {
    const huge = `{"padding":"${"a".repeat(MAX_MESSAGE_BYTES + 16)}"}`;
    expect(parseMobileBridgeMessage(huge, { expectedNonce: NONCE })).toEqual({
      ok: false,
      error: { code: "payload-too-large" },
    });
  });

  it.each(["", "x".repeat(129)])("rejects the malformed message id %p", (messageId) => {
    expect(parse(message({ messageId })).ok).toBe(false);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects the polluting key %s", (key) => {
    const raw = `{"protocolVersion":${MOBILE_PROTOCOL_MAX},"type":"snapshot.request","messageId":"m","channelNonce":"${NONCE}","sentAtMs":${NOW},"payload":{"${key}":{"polluted":true}}}`;
    expect(parseMobileBridgeMessage(raw, { expectedNonce: NONCE, nowMs: NOW })).toEqual({
      ok: false,
      error: { code: "prototype-pollution" },
    });
  });

  it("rejects a replacement that does not name the plan it takes the place of", () => {
    const replacement = (payload: object) =>
      parse(
        message({
          type: "session.replace",
          payload: { startPackage: groundPackage(), ...payload },
        }),
      );
    expect(replacement({ replaces: "s1:route:1" }).ok).toBe(true);
    expect(replacement({}).ok).toBe(false);
  });

  it("rejects a non-string input", () => {
    expect(parseMobileBridgeMessage(42 as unknown as string)).toEqual({
      ok: false,
      error: { code: "invalid-message" },
    });
  });
});

describe("error hygiene", () => {
  it("never returns the offending input", () => {
    const secret = "super-secret-refresh-token";
    const bad = { ...groundPackage(), mode: secret };
    const result = parse(message({ payload: { startPackage: bad } }));
    expect(result.ok).toBe(false);
    const serialized = JSON.stringify(result);
    if (result.ok) throw new Error("Expected refusal");
    expect(Object.keys(result.error)).toEqual(["code"]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("8.6");
  });
});

describe("native messages", () => {
  it("accepts a native hello", () => {
    const hello = message({
      type: "native.hello",
      payload: {
        shellVersion: "1.0.0",
        shellBuild: "1",
        selectedProtocolVersion: MOBILE_PROTOCOL_MAX,
        minProtocolVersion: MOBILE_PROTOCOL_MIN,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
        platform: "ios",
        capabilities: {
          groundNavigation: false,
          transitNavigation: false,
          backgroundLocation: true,
          localNotifications: true,
          speech: true,
        },
        permission: "not-determined",
        locationDriver: "expo",
        activeSession: null,
        forMessageId: "web-hello-1",
      },
    });
    expect(parse(hello).ok).toBe(true);
  });

  it("rejects a native error carrying a payload dump", () => {
    const bad = message({
      type: "native.error",
      payload: { code: "invalid-message", raw: { coords: [8.6, 50.1] } },
    });
    expect(parse(bad).ok).toBe(false);
  });
});

describe("current protocol vocabulary", () => {
  const envelope = (type: string, payload: unknown) => ({
    protocolVersion: MOBILE_PROTOCOL_MAX,
    type,
    messageId: "w1",
    channelNonce: "nonce",
    sentAtMs: 1_700_000_000_000,
    payload,
  });

  it("accepts a bounded location request", () => {
    const parsed = webToNativeSchema.safeParse(
      envelope("location.request", {
        requestId: "r1",
        accuracy: "precise",
        timeoutMs: 10_000,
        maxAgeMs: 15_000,
      }),
    );

    expect(parsed.success).toBe(true);
  });

  it("knows no location request that keeps watching", () => {
    const parsed = webToNativeSchema.parse(
      envelope("location.request", {
        requestId: "r1",
        accuracy: "precise",
        timeoutMs: 10_000,
        maxAgeMs: 15_000,
        watch: true,
      }),
    );

    // There is exactly one location producer, and a page that could ask for a
    // second stream could be talked into asking for one.
    expect(parsed.payload).not.toHaveProperty("watch");
  });

  it.each([500, 45_000])("refuses an out-of-range location timeout of %i ms", (timeoutMs) => {
    expect(
      webToNativeSchema.safeParse(
        envelope("location.request", {
          requestId: "r1",
          accuracy: "precise",
          timeoutMs,
          maxAgeMs: 0,
        }),
      ).success,
    ).toBe(false);
  });

  it("accepts only the three settings targets", () => {
    for (const target of ["location", "notifications", "application"]) {
      expect(webToNativeSchema.safeParse(envelope("settings.open", { target })).success).toBe(true);
    }
  });

  it("refuses a settings URI", () => {
    // An arbitrary settings URI is an arbitrary intent, and the shell is not a
    // browser for the page to steer.
    expect(
      webToNativeSchema.safeParse(envelope("settings.open", { target: "app-settings://root" }))
        .success,
    ).toBe(false);
    expect(
      webToNativeSchema.parse(
        envelope("settings.open", { target: "location", uri: "app-settings://root" }),
      ).payload,
    ).toEqual({ target: "location" });
  });

  it("accepts a bounded deep link and refuses an oversize one", () => {
    expect(
      nativeToWebSchema.safeParse(envelope("deep-link.open", { kind: "map", query: "?q=cafe" }))
        .success,
    ).toBe(true);
    expect(
      nativeToWebSchema.safeParse(envelope("deep-link.open", { kind: "active-navigation" }))
        .success,
    ).toBe(true);
    expect(
      nativeToWebSchema.safeParse(
        envelope("deep-link.open", { kind: "map", query: "?q=".concat("x".repeat(4_000)) }),
      ).success,
    ).toBe(false);
  });

  it("refuses a deep link that carries a whole URL", () => {
    expect(
      nativeToWebSchema.safeParse(
        envelope("deep-link.open", { kind: "map", url: "https://elsewhere.example/" }),
      ).success,
    ).toBe(false);
  });

  it("opens the system browser only for the listed purposes", () => {
    const open = (purpose: string) =>
      webToNativeSchema.safeParse(envelope("auth.open", { requestId: "r1", purpose })).success;

    expect(AUTH_PURPOSES).toEqual(["sign-in", "link-provider", "add-passkey"]);
    expect(AUTH_PURPOSES.every(open)).toBe(true);
    expect(open("delete-account")).toBe(false);
    expect(open("https://elsewhere.example/")).toBe(false);
  });

  it("carries an opaque handoff code and never a token", () => {
    const parsed = nativeToWebSchema.safeParse(
      envelope("auth.result", {
        requestId: "r1",
        status: "ok",
        handoffCode: "opaque-code",
        accessToken: "secret",
      }),
    );

    expect(parsed.success).toBe(false);
  });
});

describe("reply correlation", () => {
  it("accepts a bounded request id on a snapshot response", () => {
    expect(
      nativeToWebSchema.safeParse({
        protocolVersion: MOBILE_PROTOCOL_MAX,
        type: "snapshot.update",
        messageId: "native-1",
        channelNonce: "nonce",
        sentAtMs: 1_700_000_000_000,
        payload: { snapshot: {}, forMessageId: "web-1" },
      }).success,
    ).toBe(true);
  });

  it("requires correlation on a direct response", () => {
    expect(
      nativeToWebSchema.safeParse({
        protocolVersion: MOBILE_PROTOCOL_MAX,
        type: "location.result",
        messageId: "native-1",
        channelNonce: "nonce",
        sentAtMs: NOW,
        payload: { requestId: "location-1", status: "timeout" },
      }).success,
    ).toBe(false);
  });
});

describe("ground route child receipt validation", () => {
  const receipt = () => ({ sourceId: "child", name: "Child", publisher: { name: "Acquired" } });
  function attributedPackage() {
    const credit = receipt();
    const step = {
      instruction: "Continue",
      contributors: [credit],
      fieldContributors: { instruction: [credit], geometry: [] },
      verbalPre: "Keep going",
      lanes: [{ valid: true }],
      exit: 4,
    };
    const childRoute = {
      ...route(),
      steps: [step],
      legs: [
        {
          distance: 10,
          duration: 2,
          geometry: [line(0), line(1)],
          contributors: [],
          fieldContributors: { steps: [credit], geometry: [] },
          steps: [structuredClone(step)],
          engineLegId: "leg-1",
        },
      ],
    };
    return {
      credit,
      step,
      value: { ...groundPackage(), route: childRoute, alternatives: [structuredClone(childRoute)] },
    };
  }

  it("copies recognized child receipt trees at the actual wire schema boundary", () => {
    const { credit, step, value } = attributedPackage();
    const expected = JSON.parse(JSON.stringify(value));
    const parsed = webToNativeSchema.parse(message({ payload: { startPackage: value } }));
    credit.publisher.name = "Replacement";
    step.contributors.length = 0;
    step.fieldContributors.geometry.push(receipt() as never);
    for (const route of [value.route, ...value.alternatives]) {
      for (const child of [first(route.steps), first(route.legs), first(first(route.legs).steps)]) {
        for (const credit of child.contributors) credit.publisher.name = "Mutated child";
        for (const credits of Object.values(child.fieldContributors)) {
          for (const credit of credits) credit.publisher.name = "Mutated child field";
        }
      }
    }
    expect((parsed.payload as { startPackage: unknown }).startPackage).toEqual(expected);
    const wire = parse(message({ payload: { startPackage: expected } }));
    expect(wire.ok).toBe(true);
    if (wire.ok)
      expect((wire.message.payload as { startPackage: unknown }).startPackage).toEqual(expected);
  });

  it.each(["step", "leg", "legStep", "alternativeStep", "alternativeLeg", "alternativeLegStep"])(
    "rejects malformed receipts at %s",
    (target) => {
      const { value } = attributedPackage();
      const route = target.startsWith("alternative") ? first(value.alternatives) : value.route;
      const key = target.replace("alternative", "").toLowerCase();
      const child =
        key === "leg"
          ? first(route.legs)
          : key === "legstep"
            ? first(first(route.legs).steps)
            : first(route.steps);
      (child as Record<string, unknown>).contributors = { sourceId: "invalid" };
      expect(errorCodeOf(parse(message({ payload: { startPackage: value } })))).toBe(
        "invalid-message",
      );
    },
  );

  it.each(["step", "leg", "legStep"])("rejects malformed field receipts at %s", (target) => {
    const { value } = attributedPackage();
    const child =
      target === "leg"
        ? first(value.route.legs)
        : target === "legStep"
          ? first(first(value.route.legs).steps)
          : first(value.route.steps);
    (child as Record<string, unknown>).fieldContributors = {
      instruction: [{ sourceId: "missing-name" }],
    };
    expect(errorCodeOf(parse(message({ payload: { startPackage: value } })))).toBe(
      "invalid-message",
    );
  });

  it("keeps aggregate child-step limits after validating receipt trees", () => {
    const { value } = attributedPackage();
    first(value.route.legs).steps = Array.from({ length: MAX_TOTAL_STEPS + 1 }, () => ({
      ...first(value.route.steps),
      contributors: [],
    }));
    expect(errorCodeOf(parse(message({ payload: { startPackage: value } })))).toBe(
      "too-many-steps",
    );
  });
});

describe("archive contract", () => {
  const packageId = `omp2-${"a".repeat(64)}`;
  const sha256 = "b".repeat(64);
  const assetKey = "c".repeat(64);
  const sampleRecord = {
    id: packageId,
    name: "Berlin",
    manifest: {
      schemaVersion: 2 as const,
      packageId,
      requestKey: "req-1",
      dataset: {
        id: "openmapx" as const,
        version: "2026-01",
        generatedAt: "2026-01-01T00:00:00.000Z",
        sourceMaxZoom: 14,
        tileSchema: "openmaptiles" as const,
      },
      coverage: {
        bbox: { west: 13.2, south: 52.4, east: 13.6, north: 52.6 },
        minZoom: 10,
        maxZoom: 14,
      },
      archive: {
        url: `/api/offline/packages/${packageId}/archive`,
        contentType: "application/vnd.pmtiles" as const,
        byteLength: 1024,
        sha256,
        etag: `sha256-${sha256}`,
      },
      glyphs: {
        version: "glyphs-v1",
        urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
      },
      attribution: ["© OpenStreetMap contributors"],
    },
    status: "downloading" as const,
    bytesReceived: 512,
    bytesTotal: 1024,
    verifiedPrefixBytes: 512,
    createdAt: NOW,
    updatedAt: NOW,
  };

  it("keeps unavailable archive metadata closed and distinguishable from absence", () => {
    for (const state of ["unsupported", "unreadable", "orphaned"]) {
      const entry = { state, packageId, readyBytes: 123456, partialBytes: null };
      for (const [type, payload] of [
        ["archive.record", { ...entry, forMessageId: "w1" }],
        ["archive.listed", { records: [entry], forMessageId: "w1" }],
        ["archive.delete", { packageId, unavailable: entry }],
      ] as const) {
        expect(parse(message({ type, payload })).ok, type).toBe(true);
      }
      for (const extra of [
        { recordJson: "{}" },
        { path: "/tmp" },
        { packageId: "../x" },
        { partialBytes: -1 },
        { state: "deleted" },
        { record: null },
      ]) {
        expect(
          parse(
            message({
              type: "archive.record",
              payload: { ...entry, ...extra, forMessageId: "w1" },
            }),
          ).ok,
        ).toBe(false);
      }
    }
    expect(
      parse(
        message({
          type: "archive.record",
          payload: { record: null, readyBytes: 3, partialBytes: null, forMessageId: "w1" },
        }),
      ).ok,
    ).toBe(false);
  });

  it("round-trips archive commands and replies", () => {
    const pairs: Array<[string, Record<string, unknown>]> = [
      ["archive.list", {}],
      ["archive.get", { packageId }],
      ["archive.put", { record: sampleRecord }],
      ["archive.delete", { packageId }],
      ["archive.stat", { packageId, stage: "partial" }],
      ["archive.read", { packageId, stage: "ready", offset: 0, length: 127 }],
      ["archive.append", { packageId, data: "AQID", byteLength: 3 }],
      ["archive.truncate", { packageId, size: 0 }],
      ["archive.finalize", { packageId }],
      ["archive.verify", { packageId }],
      ["archive.estimate", {}],
      ["archive.glyph-read", { version: "glyphs-v1", assetKey, offset: 0 }],
      [
        "archive.glyph-write",
        { version: "glyphs-v1", assetKey, offset: 0, data: "AQID", byteLength: 3, eof: true },
      ],
      ["archive.glyph-delete", { version: "glyphs-v1" }],
      ["archive.glyph-delete", { version: "glyphs-v1", assetKey }],
      [
        "archive.listed",
        {
          records: [{ record: sampleRecord, readyBytes: null, partialBytes: 512 }],
          forMessageId: "w1",
        },
      ],
      [
        "archive.record",
        { record: sampleRecord, readyBytes: null, partialBytes: 512, forMessageId: "w1" },
      ],
      ["archive.status", { exists: true, byteLength: 512, forMessageId: "w1" }],
      ["archive.chunk", { offset: 0, data: "AQID", byteLength: 3, eof: true, forMessageId: "w1" }],
      ["archive.written", { byteLength: 515, forMessageId: "w1" }],
      ["archive.finalized", { byteLength: 1024, sha256, forMessageId: "w1" }],
      ["archive.verified", { ok: true, byteLength: 1024, forMessageId: "w1" }],
      ["archive.estimated", { usage: 1024, available: 10_000, forMessageId: "w1" }],
      [
        "archive.glyph-chunk",
        {
          exists: true,
          offset: 0,
          data: "AQID",
          byteLength: 3,
          totalBytes: 3,
          eof: true,
          forMessageId: "w1",
        },
      ],
      ["archive.ok", { forMessageId: "w1" }],
    ];
    for (const [type, payload] of pairs) {
      expect(parse(message({ type, payload })).ok, type).toBe(true);
      const extended = parse(message({ type, payload: { ...payload, extra: true } }));
      // Refused where the schema is strict, and dropped anywhere else.
      if (!extended.ok) expect(extended.error.code, type).toBe("invalid-message");
      else expect(extended, type).toEqual(parse(message({ type, payload })));
    }
  });

  it("refuses path traversal, oversized chunks and mismatched base64 lengths", () => {
    for (const badId of ["../etc/passwd", "omp2-abc", `omp2-${"A".repeat(64)}`, "omp2-../foo"]) {
      expect(parse(message({ type: "archive.get", payload: { packageId: badId } })).ok).toBe(false);
    }
    // An archive belongs to the server the app shows. No page names another.
    expect(
      parse(message({ type: "archive.list", payload: { instanceKey: "a".repeat(64) } })),
    ).toMatchObject({ ok: true, message: { payload: {} } });
    expect(
      parse(
        message({
          type: "archive.glyph-read",
          payload: { version: "../other", assetKey, offset: 0 },
        }),
      ).ok,
    ).toBe(false);
    expect(
      parse(
        message({
          type: "archive.glyph-read",
          payload: { version: "glyphs-v1", assetKey: "../secret", offset: 0 },
        }),
      ).ok,
    ).toBe(false);
    expect(
      parse(
        message({
          type: "archive.append",
          payload: { packageId, data: "AQID", byteLength: 4 },
        }),
      ).ok,
    ).toBe(false);
    expect(
      parse(
        message({
          type: "archive.read",
          payload: { packageId, stage: "ready", offset: 0, length: 24_577 },
        }),
      ).ok,
    ).toBe(false);
  });
});

describe("mobile protocol: files the page saves", () => {
  it("round-trips the commands and their replies", () => {
    const pairs: Array<[string, Record<string, unknown>]> = [
      ["export.append", { offset: 24_576, data: "AQID", byteLength: 3 }],
      ["export.save", { name: "Trip.gpx", byteLength: 3 }],
      ["export.appended", { forMessageId: "w1" }],
      ["export.saved", { status: "saved", forMessageId: "w1" }],
      ["export.saved", { status: "cancelled", forMessageId: "w1" }],
    ];
    for (const [type, payload] of pairs)
      expect(parse(message({ type, payload })), type).toMatchObject({
        ok: true,
        message: { type, payload },
      });
  });

  it("lets the page name neither a place to write to nor a type", () => {
    const payload = { name: "Trip.gpx", byteLength: 3 };
    const wanted = { ...payload, path: "/sdcard/x", uri: "content://x", type: "text/html" };
    const result = parse(message({ type: "export.save", payload: wanted }));
    expect(result.ok && result.message.payload).toEqual(payload);
  });

  it.each([
    ["a frame of another length", "export.append", { offset: 0, data: "AQID", byteLength: 4 }],
    ["an empty frame", "export.append", { offset: 0, data: "", byteLength: 0 }],
    [
      "more than a file may hold",
      "export.append",
      { offset: MAX_SAVED_FILE_BYTES - 2, data: "AQID", byteLength: 3 },
    ],
    ["too large a file", "export.save", { name: "a.zip", byteLength: MAX_SAVED_FILE_BYTES + 1 }],
    ["a file without a name", "export.save", { name: "", byteLength: 3 }],
  ])("refuses %s", (_label, type, payload) => {
    expect(parse(message({ type, payload })).ok).toBe(false);
  });
});
