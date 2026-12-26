const mockPreferences = {
  locale: "de",
  units: "metric",
  avoidHighways: false,
  avoidTolls: false,
  avoidFerries: false,
  settings: {
    voiceEnabled: true,
    keepScreenOn: true,
    voiceTiming: "normal",
    speedCameraAlerts: false,
    incidentAlerts: false,
    avoidIncidents: false,
    fasterRoutes: false,
    autoSwitchFasterRoutes: false,
  },
};
const mockDriver = {
  isRunning: jest.fn(async () => false),
  getCurrentFix: jest.fn(async () => ({ coords: [6.0834, 50.7753], timestampMs: 0, accuracy: 9 })),
};
jest.mock("../bridge/receiveCarDestinations", () => ({
  readCarDestinations: jest.fn(() => mockPreferences),
}));
jest.mock("../location/createLocationDriver", () => ({ createLocationDriver: () => mockDriver }));

const mockPlan = jest.fn();
const mockStart = jest.fn();
jest.mock("./CarRoutePlanner", () => ({
  ...jest.requireActual("./CarRoutePlanner"),
  CarRoutePlanner: jest.fn(() => ({
    plan: mockPlan,
    start: mockStart,
    cancel: jest.fn(),
    candidateGeometry: () => [
      [13.41, 52.52],
      [13.38, 52.52],
    ],
    previewRoutes: () => [
      {
        coordinates: [
          [6, 50],
          [7, 51],
        ],
      },
      {
        coordinates: [
          [6, 50],
          [7.5, 51],
        ],
      },
    ],
  })),
}));

import { MOBILE_PROTOCOL_MAX } from "@openmapx/core/navigation";
import { AUTO_DRIVE_ORIGIN, CarCommands } from "./CarCommands";
import type { NativeCar } from "./nativeCar";

function native() {
  const results: unknown[] = [];
  const previews: unknown[] = [];
  const car = {
    result: jest.fn(async (json: string) => {
      results.push(JSON.parse(json));
    }),
    preview: jest.fn(async (json: string) => {
      previews.push(JSON.parse(json));
    }),
    startEligible: jest.fn(async () => true),
    requestCredits: jest.fn(async () => "probe1"),
    creditsCurrent: jest.fn(() => true),
  } as unknown as NativeCar;
  return { car, results, previews };
}
const destination = { id: "berlin", label: "Berlin", coordinates: [13.4, 52.5] };
const commands = (car: NativeCar) =>
  new CarCommands(car, "https://openmapx.com", "https://openmapx.com", async () => {
    throw new Error("unused");
  });

beforeEach(() => {
  mockPlan.mockReset();
  mockStart.mockReset();
});

test("sends each route's time and distance with the preview", async () => {
  const { car, results, previews } = native();
  mockPlan.mockResolvedValue([
    {
      coordinates: [
        [6, 50],
        [13.4, 52.5],
      ],
      contributors: [],
      credit: "",
      durationSeconds: 23820,
      distanceMeters: 637000,
    },
  ]);
  await commands(car).handle(
    `car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`,
  );
  expect(previews).toEqual([
    {
      v: 1,
      type: "car-preview",
      planId: "p1",
      routes: [
        {
          contributors: [],
          coordinates: [
            [6, 50],
            [13.4, 52.5],
          ],
        },
      ],
      selected: 0,
    },
  ]);
  expect(results).toEqual([
    {
      planId: "p1",
      routes: [
        {
          index: 0,
          credit: "",
          durationSeconds: 23820,
          distanceMeters: 637000,
          // The phone banner's rounding, shown by the car as is.
          distance: { value: 637, unit: "km", decimals: 0 },
        },
      ],
    },
  ]);
});

test("reports why planning failed instead of always asking for phone setup", async () => {
  const { car, results } = native();
  mockPlan.mockRejectedValue(new Error("location-unavailable"));
  await commands(car).handle(
    `car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`,
  );
  expect(results).toEqual([{ error: "location-unavailable" }]);
});

const shortRoute = {
  coordinates: [
    [6, 50],
    [7.5, 51],
  ],
  contributors: [],
  credit: "",
  durationSeconds: 25,
  distanceMeters: 30,
};
const planCommand = `car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`;
const startCommand = `car:${JSON.stringify({ action: "start", planId: "p1", index: 0 })}`;

test("re-highlights a selected route and clears the preview once the trip starts", async () => {
  const { car, results, previews } = native();
  mockPlan.mockResolvedValue([
    {
      coordinates: [
        [6, 50],
        [7, 51],
      ],
      contributors: [],
      credit: "",
      durationSeconds: 1,
      distanceMeters: 1,
    },
    shortRoute,
  ]);
  mockStart.mockResolvedValue({ type: "session.started", payload: {} });
  const c = commands(car);
  await c.handle(`car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`);
  await c.handle(`car:${JSON.stringify({ action: "select", planId: "p1", index: 1 })}`);
  expect(previews.at(-1)).toMatchObject({ type: "car-preview", selected: 1 });
  await c.handle(`car:${JSON.stringify({ action: "start", planId: "p1", index: 1 })}`);
  expect(car.requestCredits).toHaveBeenCalledWith("p1", 1);
  expect(mockStart).toHaveBeenCalledWith(1, undefined, expect.any(Function));
  expect(previews.at(-1)).toEqual({ v: 1, type: "car-preview", routes: [] });
  expect(results.at(-1)).toEqual({ started: true });
});

test("only refusals the phone can fix ask for phone setup", async () => {
  for (const [code, error] of [
    ["app-not-visible", "phone-setup"],
    ["driver-start-failed", "unavailable"],
  ] as const) {
    const { car, results } = native();
    mockStart.mockResolvedValue({ type: "native.error", payload: { code } });
    const c = commands(car);
    mockPlan.mockResolvedValue([shortRoute]);
    await c.handle(planCommand);
    await c.handle(startCommand);
    expect(results.at(-1)).toEqual({ started: false, error });
  }
});

test("biases search to the car's rounded position", async () => {
  jest.useFakeTimers();
  const fetchMock = jest.fn(async () => ({ ok: true, json: async () => [] }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    const { car } = native();
    await commands(car).handle(`car:${JSON.stringify({ action: "search", query: "berlin" })}`);
    await jest.advanceTimersByTimeAsync(400);
    const calls = fetchMock.mock.calls as unknown as [string][];
    const url = new URL(calls[0]?.[0] ?? "");
    expect(url.searchParams.get("lat")).toBe("50.78");
    expect(url.searchParams.get("lng")).toBe("6.08");
  } finally {
    globalThis.fetch = realFetch;
    jest.useRealTimers();
  }
});

test("names its protocol and shows an update request when the server refuses it", async () => {
  jest.useFakeTimers();
  const fetchMock = jest.fn(
    async () =>
      new Response(
        JSON.stringify({ error: "Update the app.", code: "MOBILE_PROTOCOL_UNSUPPORTED" }),
        { status: 426, headers: { "content-type": "application/json" } },
      ),
  );
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    const { car, results } = native();
    await commands(car).handle(`car:${JSON.stringify({ action: "search", query: "berlin" })}`);
    await jest.advanceTimersByTimeAsync(400);
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    const headers = new Headers(calls[0]?.[1]?.headers);
    expect(headers.get("x-openmapx-mobile-protocol")).toBe(String(MOBILE_PROTOCOL_MAX));
    expect(calls[0]?.[1]?.credentials).toBe("omit");
    expect(results).toContainEqual({ error: "update-required" });
  } finally {
    globalThis.fetch = realFetch;
    jest.useRealTimers();
  }
});

describe("Android Auto test-drive mode", () => {
  const route = {
    coordinates: [
      [13.41, 52.52],
      [13.38, 52.52],
    ],
    contributors: [],
    credit: "",
    durationSeconds: 300,
    distanceMeters: 2500,
  };

  test("plans from Berlin and replays the started route, whatever the phone's state", async () => {
    const { car, results } = native();
    (car.startEligible as jest.Mock).mockResolvedValue(false);
    const prepare = jest.fn(async () => {});
    const stop = jest.fn(async () => {});
    const c = new CarCommands(
      car,
      "https://openmapx.com",
      "https://openmapx.com",
      async () => {
        throw new Error("unused");
      },
      prepare,
      stop,
    );
    expect(await c.handle("auto-drive")).toBe(true);
    mockPlan.mockResolvedValue([route]);
    await c.handle(`car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`);
    expect(mockPlan).toHaveBeenCalledWith(destination, mockPreferences, AUTO_DRIVE_ORIGIN);
    mockStart.mockResolvedValue({ type: "session.started", payload: {} });
    await c.handle(`car:${JSON.stringify({ action: "start", planId: "p1", index: 0 })}`);
    expect(prepare).toHaveBeenCalledWith([
      [13.41, 52.52],
      [13.38, 52.52],
    ]);
    expect(results.at(-1)).toEqual({ started: true });
    expect(stop).not.toHaveBeenCalled();
  });

  test("removes the replay when the start fails", async () => {
    const { car } = native();
    const stop = jest.fn(async () => {});
    const c = new CarCommands(
      car,
      "https://openmapx.com",
      "https://openmapx.com",
      async () => {
        throw new Error("unused");
      },
      async () => {},
      stop,
    );
    await c.handle("auto-drive");
    mockPlan.mockResolvedValue([route]);
    await c.handle(planCommand);
    mockStart.mockResolvedValue({ type: "native.error", payload: { code: "session-active" } });
    await c.handle(`car:${JSON.stringify({ action: "start", planId: "p1", index: 0 })}`);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test("ordinary sessions never replay and plan from the phone's position", async () => {
    const { car } = native();
    const prepare = jest.fn(async () => {});
    const c = new CarCommands(
      car,
      "https://openmapx.com",
      "https://openmapx.com",
      async () => {
        throw new Error("unused");
      },
      prepare,
    );
    mockPlan.mockResolvedValue([route]);
    await c.handle(`car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`);
    expect(mockPlan).toHaveBeenCalledWith(destination, mockPreferences, undefined);
    mockStart.mockResolvedValue({ type: "session.started", payload: {} });
    await c.handle(`car:${JSON.stringify({ action: "start", planId: "p1", index: 0 })}`);
    expect(prepare).not.toHaveBeenCalled();
  });
});

test("a search still in flight does not overwrite the plan's result", async () => {
  jest.useFakeTimers();
  let answer: ((value: unknown) => void) | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = jest.fn(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  ) as unknown as typeof fetch;
  try {
    const { car, results } = native();
    mockPlan.mockResolvedValue([
      {
        coordinates: [
          [6, 50],
          [7, 51],
        ],
        contributors: [],
        credit: "",
        durationSeconds: 1,
        distanceMeters: 1,
      },
    ]);
    const c = commands(car);
    await c.handle(`car:${JSON.stringify({ action: "search", query: "berlin" })}`);
    await jest.advanceTimersByTimeAsync(400);
    await c.handle(`car:${JSON.stringify({ action: "plan", planId: "p1", destination })}`);
    answer?.({ ok: true, status: 200, headers: new Headers(), json: async () => [] });
    await jest.advanceTimersByTimeAsync(100);
    expect(results.at(-1)).toMatchObject({ routes: [expect.anything()] });
  } finally {
    globalThis.fetch = realFetch;
    jest.useRealTimers();
  }
});

it("starts the confirmed replacement only after probing its exact candidate", async () => {
  const { car, results } = native();
  const c = commands(car);
  mockPlan.mockResolvedValue([shortRoute]);
  mockStart.mockResolvedValue({ type: "session.started" });
  await c.handle(planCommand);
  await c.handle('car:{"action":"start","planId":"p1","index":0,"replaceSessionId":"running"}');
  expect(car.requestCredits).toHaveBeenCalledWith("p1", 0);
  expect(mockStart).toHaveBeenCalledWith(0, "running", expect.any(Function));
  expect(results.at(-1)).toEqual({ started: true });
});
it("keeps lists with original route indices and clears the entire preview after missing evidence or failed transport", async () => {
  for (const bad of [{ ...shortRoute, contributors: undefined }, shortRoute]) {
    const { car, results, previews } = native();
    if (bad === shortRoute) (car.preview as jest.Mock).mockRejectedValueOnce(new Error("lost"));
    const c = commands(car);
    mockPlan.mockResolvedValue([shortRoute, bad]);
    await c.handle(planCommand);
    expect(previews.at(-1)).toEqual({ v: 1, type: "car-preview", routes: [] });
    expect(results.at(-1)).toMatchObject({
      routes: [
        { index: 0, credit: "" },
        { index: 1, credit: "" },
      ],
    });
    await c.handle(startCommand);
    expect(mockStart).not.toHaveBeenCalled();
  }
});
it("strips upstream search receipts from the destination and retains empty label overrides", async () => {
  jest.useFakeTimers();
  const save = globalThis.fetch;
  const ignored = { name: "Ignored", sourceId: "other" };
  globalThis.fetch = jest.fn(
    async () =>
      new Response(
        JSON.stringify([
          {
            ...destination,
            contributors: [ignored],
            fieldContributors: {
              label: [
                {
                  name: "Label",
                  sourceId: "a",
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
                },
              ],
            },
          },
          { ...destination, contributors: [ignored], fieldContributors: { label: [] } },
          destination,
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  try {
    const { car, results } = native();
    await commands(car).handle('car:{"action":"search","query":"Berlin"}');
    await jest.advanceTimersByTimeAsync(500);
    expect(results.at(-1)).toEqual({
      results: [
        { destination, credit: expect.stringContaining("Label (https://example.com/)") },
        { destination, credit: "" },
        { credit: null },
      ],
    });
  } finally {
    globalThis.fetch = save;
    jest.useRealTimers();
  }
});
it("does not start or leave a pending decision after a missing or timed-out renderer", async () => {
  jest.useFakeTimers();
  try {
    const { car, results } = native();
    const c = commands(car);
    mockPlan.mockResolvedValue([shortRoute]);
    await c.handle(planCommand);
    (car.requestCredits as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const pending = c.handle(startCommand);
    await jest.advanceTimersByTimeAsync(2000);
    await pending;
    expect(results.at(-1)).toMatchObject({ started: false, error: "credit-unavailable" });
    expect(mockStart).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});
it.each(["disconnect", "destinations-changed", "select", "plan", "cancel"])(
  "discards a late positive decision after %s",
  async (action) => {
    const { car } = native();
    const c = commands(car);
    mockPlan.mockResolvedValue([shortRoute, shortRoute]);
    await c.handle(planCommand);
    let done: (answer: string) => void = () => {};
    const requested = new Promise<void>((ready) => {
      (car.requestCredits as jest.Mock).mockImplementation(() => {
        ready();
        return new Promise((resolve) => {
          done = resolve;
        });
      });
    });
    const pending = c.handle(startCommand);
    await Promise.race([requested, pending]);
    if (action === "disconnect") c.disconnect();
    else if (action === "destinations-changed") await c.handle(action);
    else if (action === "plan") await c.handle(planCommand.replace("p1", "p2"));
    else if (action === "cancel") c.cancel();
    else
      for (const index of [1, 0])
        await c.handle(`car:${JSON.stringify({ action: "select", planId: "p1", index })}`);
    done("late");
    await pending;
    expect(mockStart).not.toHaveBeenCalled();
  },
);
it("tears down a prepared simulation if the credited document changes before submission", async () => {
  const { car } = native();
  const stop = jest.fn(async () => {});
  const c = new CarCommands(
    car,
    "",
    "",
    jest.fn(),
    async () => {
      (car.creditsCurrent as jest.Mock).mockReturnValue(false);
    },
    stop,
  );
  mockPlan.mockResolvedValue([shortRoute]);
  await c.handle("auto-drive");
  await c.handle(planCommand);
  await c.handle(startCommand);
  expect(mockStart).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledTimes(1);
});

it("does not deliver an unsupported route or signed trip metadata through a preview", async () => {
  const { car, previews, results } = native();
  const c = commands(car);
  mockPlan.mockResolvedValue([
    {
      ...shortRoute,
      contributors: [{ sourceId: "x", name: "Provider", notes: "A clickable link is required" }],
      tripSecret: "secret",
    },
  ]);
  await c.handle(planCommand);
  expect(previews).toEqual([{ v: 1, type: "car-preview", routes: [] }]);
  expect(results[0]).toMatchObject({ routes: [{ index: 0, credit: "" }] });
  await c.handle(startCommand);
  expect(car.requestCredits).not.toHaveBeenCalled();
});
