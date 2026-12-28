import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setup } from "../index";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-04-05T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("captures only the retained station supplier before dedupe and cache", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        String(url).includes("opensensemap")
          ? [
              {
                _id: "osm",
                name: "winner",
                currentLocation: { coordinates: [6, 51] },
                exposure: "outdoor",
                sensors: [
                  {
                    title: "Temperature",
                    unit: "°C",
                    sensorType: "temp",
                    lastMeasurement: { value: "20", createdAt: "2026-04-05T11:55:00Z" },
                  },
                ],
              },
            ]
          : [
              {
                id: 1,
                timestamp: "2026-04-05 11:55:00",
                location: { id: 1, latitude: "51", longitude: "6", indoor: 0 },
                sensor: { id: 1, sensor_type: { name: "BME280" } },
                sensordatavalues: [{ value_type: "temperature", value: "20" }],
              },
            ],
      ),
    ),
  );
  const cacheSet = vi.fn(async (_key: string, _value: unknown) => undefined);
  const ctx = createMockIntegrationContext();
  ctx.cache.set = cacheSet;
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/stations");
  if (!route) throw new Error("Missing /stations route");
  let body: { contributors?: { sourceId: string }[] }[] = [];
  const reply = {
    send: (v: unknown) => {
      body = v as typeof body;
    },
    status: () => reply,
  };
  await route.handler(
    { query: { south: "50", west: "5", north: "52", east: "7", sensor: "temperature" } } as never,
    reply as never,
  );
  expect(body).toHaveLength(1);
  expect(body[0]?.contributors?.map((a) => a.sourceId)).toEqual(["opensensemap"]);
  expect(cacheSet.mock.calls[0]?.[1]).toEqual(body);
});
it("UV has no Sensor.Community contribution", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json([
        {
          _id: "uv",
          name: "UV",
          currentLocation: { coordinates: [6, 51] },
          exposure: "outdoor",
          sensors: [
            {
              title: "UV",
              unit: "μW/cm²",
              sensorType: "uv",
              lastMeasurement: { value: "300", createdAt: "2026-04-05T11:55:00Z" },
            },
          ],
        },
      ]),
    ),
  );
  const ctx = createMockIntegrationContext();
  setup(ctx);
  let body: { contributors?: { sourceId: string }[] }[] = [];
  const reply = {
    send: (v: unknown) => {
      body = v as typeof body;
    },
    status: () => reply,
  };
  const route = ctx.registered.routes.find((r) => r.path === "/stations");
  if (!route) throw new Error("Missing /stations route");
  await route.handler(
    { query: { south: "50", west: "5", north: "52", east: "7", sensor: "uv" } } as never,
    reply as never,
  );
  expect(body[0]?.contributors?.map((a) => a.sourceId)).toEqual(["opensensemap"]);
});

/** Read the real registered route with controlled upstream bytes. */
async function readStations(boxes: unknown[], sensor: string, entries: unknown[] = []) {
  const fetch = vi.fn(async (url: string) =>
    Response.json(String(url).includes("opensensemap") ? boxes : entries),
  );
  vi.stubGlobal("fetch", fetch);
  const ctx = createMockIntegrationContext();
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/stations");
  if (!route) throw new Error("Missing /stations route");
  let body: unknown;
  const status = vi.fn();
  const reply = {
    send: vi.fn((value: unknown) => {
      body = value;
    }),
    status,
  };
  status.mockReturnValue(reply);
  await route.handler(
    { query: { south: "50", west: "-1", north: "53", east: "14", sensor } } as never,
    reply as never,
  );
  return { body, reply, fetch };
}

const measuredSensor = (
  title: string,
  value: string,
  unit = "°C",
  createdAt = "2026-04-05T11:51:42.666Z",
) => ({
  title,
  unit,
  sensorType: "HDC1008",
  lastMeasurement: { value, createdAt },
});
const stationBox = (id: string, sensors: unknown[], extra: Record<string, unknown> = {}) => ({
  _id: id,
  name: id,
  currentLocation: { coordinates: [13.431, 52.479] },
  exposure: "outdoor",
  sensors,
  ...extra,
});

it.each([
  ["temperature", "Temperatur", "19.19", 19.19, "°C"],
  ["temperature", "Temperature", "14.5", 14.5, "°C"],
  ["humidity", "rel. Luftfeuchte", "61.34", 61.34, "%"],
  ["humidity", "Humidity", "72.3", 72.3, "%"],
  ["pm25", "PM2.5", "2.1", 2.1, "µg/m³"],
  ["pm10", "PM10", "5.3", 5.3, "µg/m³"],
  ["humidity", "Luftfeuchtigkeit", "61.3", 61.3, "%"],
  ["uv", "UV-Intensität", "412.5", 412.5, "µW/cm²"],
] as const)("maps %s from the upstream title %s", async (sensor, title, raw, value, unit) => {
  const { body } = await readStations(
    [stationBox("station", [measuredSensor(title, raw, unit)])],
    sensor,
  );
  expect(body).toEqual([
    expect.objectContaining({
      id: "station",
      name: "station",
      lat: 52.479,
      lng: 13.431,
      value,
      unit,
      sensorTitle: title,
      sensorType: "HDC1008",
      lastUpdated: "2026-04-05T11:51:42.666Z",
      exposure: "outdoor",
      model: "",
      allSensors: [{ title, value, unit }],
    }),
  ]);
});

it("keeps complete readings from matching boxes and skips malformed or nonmatching measurements", async () => {
  const german = stationBox(
    "Wittenau",
    [
      measuredSensor("Temperatur", "19.19"),
      measuredSensor("rel. Luftfeuchte", "61.34", "%"),
      measuredSensor("Luftdruck", "1006.96", "hPa"),
    ],
    { model: "homeWifi" },
  );
  const english = stationBox(
    "Bromley Station",
    [measuredSensor("Temperature", "14.5"), measuredSensor("Humidity", "72.3", "%")],
    { currentLocation: { coordinates: [-0.05, 51.41] } },
  );
  const measurementId = {
    ...measuredSensor("Temperatur", "0"),
    lastMeasurement: "57ff623df1b6070012db287e",
  };
  const missingMeasurement = { ...measuredSensor("Temperatur", "0"), lastMeasurement: undefined };
  const { body } = await readStations(
    [
      german,
      english,
      stationBox("PM Only", [measuredSensor("PM10", "5.3", "µg/m³")]),
      stationBox("Measurement ID", [measurementId]),
      stationBox("Missing measurement", [missingMeasurement]),
      stationBox("Bad value", [measuredSensor("Temperatur", "not-a-number")]),
      stationBox("Empty", []),
    ],
    "temperature",
  );
  expect(body).toEqual([
    expect.objectContaining({
      id: "Wittenau",
      name: "Wittenau",
      lat: 52.479,
      lng: 13.431,
      value: 19.19,
      model: "homeWifi",
      allSensors: [
        { title: "Temperatur", value: 19.19, unit: "°C" },
        { title: "rel. Luftfeuchte", value: 61.34, unit: "%" },
        { title: "Luftdruck", value: 1006.96, unit: "hPa" },
      ],
    }),
    expect.objectContaining({
      id: "Bromley Station",
      name: "Bromley Station",
      lat: 51.41,
      lng: -0.05,
      value: 14.5,
      model: "",
      allSensors: [
        { title: "Temperature", value: 14.5, unit: "°C" },
        { title: "Humidity", value: 72.3, unit: "%" },
      ],
    }),
  ]);
});

it("asks openSenseMap for complete boxes, the only answer that contains the sensors", async () => {
  const { fetch } = await readStations([], "temperature");
  const url = new URL(
    fetch.mock.calls.map(([u]) => u).find((u) => u.includes("opensensemap")) ?? "",
  );
  expect(url.searchParams.get("full")).toBe("true");
  expect(url.searchParams.has("date")).toBe(false);
});

it("leaves out the last readings of stations that stopped reporting", async () => {
  const { body } = await readStations(
    [
      stationBox("Silent", [measuredSensor("Temperatur", "31", "°C", "2023-07-01T10:00:00Z")]),
      stationBox("Half working", [
        measuredSensor("Temperatur", "9.5"),
        measuredSensor("PM10", "80", "µg/m³", "2025-04-05T11:51:42Z"),
      ]),
    ],
    "temperature",
  );
  expect(body).toEqual([
    expect.objectContaining({
      id: "Half working",
      allSensors: [{ title: "Temperatur", value: 9.5, unit: "°C" }],
    }),
  ]);
});

it.each([
  ["pressure", "Luftdruck", "100696", "Pa", 1006.96],
  ["pressure", "Luftdruck", "100696", "hPa", 1006.96],
  ["temperature", "Temperatur", "8", "Grad", 8],
  ["humidity", "Humidity", "72.3", "%rF", 72.3],
  ["temperature", "Temperatur", "8", "° Celsius", 8],
  ["temperature", "Temperatur", "8", "\ufffdC", 8],
  ["pm25", "PM2.5", "2.1", "ug/m3", 2.1],
  ["pm25", "PM2.5", "2.1", "\u03bcg / m^3", 2.1],
  ["pressure", "Luftdruck", "1006.96", "mBar", 1006.96],
  ["uv", "UV-Intensität", "12", "\u00b5W/cm^2", 12],
  ["noise", "Lautstärke", "48.5", "dB (A)", 48.5],
] as const)("shows %s of %s %s %s on its scale", async (sensor, title, raw, unit, value) => {
  const { body } = await readStations(
    [stationBox("station", [measuredSensor(title, raw, unit)])],
    sensor,
  );
  expect(body).toEqual([expect.objectContaining({ value })]);
});

it.each([
  ["temperature", "Temperatur", "-143", "°C"],
  ["temperature", "Temperature", "54", "°F"],
  ["temperature", "Temperatur", "54", "Grad Fahrenheit"],
  ["temperature", "Temperatur", "12", "CO2"],
  ["humidity", "Luftfeuchte", "7.2", "g/m³"],
  ["pm25", "PM2.5", "60536", "µg/m³"],
  ["pm10", "PM10", "0.1", "mg/m³"],
  ["pm10", "PM10", "8", "µg/mL"],
  ["pm10", "PM10", "8", "µg/m²"],
  ["pm10", "PM10", "8", "µg/cm³"],
  ["noise", "Noise", "73", "dB(C)"],
  ["pressure", "Luftdruck", "0", "hPa"],
  ["pressure", "Luftdruck", "800", "ppm"],
  ["pressure", "Luftdruck", "760", "mmHg"],
  ["uv", "UV-Intensität", "368634", "μW/cm²"],
  ["uv", "UV-Intensität", "12", "mW/cm²"],
] as const)("does not colour a %s of %s %s %s", async (sensor, title, raw, unit) => {
  const { body } = await readStations(
    [stationBox("station", [measuredSensor(title, raw, unit)])],
    sensor,
  );
  expect(body).toEqual([]);
});

it("takes the next sensor of a station when the first one is broken", async () => {
  const { body } = await readStations(
    [
      stationBox("station", [
        measuredSensor("Temperatur", "-143"),
        measuredSensor("Temperatur", "7.25"),
        measuredSensor("CO₂", "612", "ppm"),
      ]),
    ],
    "temperature",
  );
  expect(body).toEqual([
    expect.objectContaining({
      value: 7.25,
      allSensors: [
        { title: "Temperatur", value: 7.25, unit: "°C" },
        { title: "CO₂", value: 612, unit: "ppm" },
      ],
    }),
  ]);
});

/** One report of the DHT22 (temperature, humidity) at location 7. */
const sensorCommunityReport = (timestamp: string, temperature: string, humidity: string) => ({
  id: Date.parse(`${timestamp}Z`),
  timestamp,
  location: { id: 7, latitude: "51", longitude: "6", indoor: 0 },
  sensor: { id: 4711, sensor_type: { name: "DHT22" } },
  sensordatavalues: [
    { value_type: "temperature", value: temperature },
    { value_type: "humidity", value: humidity },
  ],
});

it("shows the newest of the repeated Sensor.Community reports, each quantity once and in UTC", async () => {
  const { body } = await readStations([], "temperature", [
    sensorCommunityReport("2026-04-05 11:55:10", "8.1", "80"),
    sensorCommunityReport("2026-04-05 11:57:40", "8.4", "79"),
    sensorCommunityReport("2026-04-05 11:52:40", "7.9", "82"),
  ]);
  expect(body).toEqual([
    expect.objectContaining({
      id: "sc-7",
      name: "Sensor.Community #4711",
      value: 8.4,
      lastUpdated: "2026-04-05T11:57:40Z",
      allSensors: [
        { title: "Temperature", sensorType: "temperature", value: 8.4, unit: "°C" },
        { title: "Humidity", sensorType: "humidity", value: 79, unit: "%" },
      ],
    }),
  ]);
});

it("keeps the openSenseMap stations when a Sensor.Community report is incomplete", async () => {
  const { body } = await readStations(
    [stationBox("station", [measuredSensor("Temperatur", "9.5")])],
    "temperature",
    [{ ...sensorCommunityReport("2026-04-05 11:55:10", "8.1", "80"), timestamp: undefined }],
  );
  expect(body).toEqual([expect.objectContaining({ id: "station" })]);
});

it("asks for the noise sensor under the name Sensor.Community gives it", async () => {
  const { fetch } = await readStations([], "noise");
  const url = fetch.mock.calls.map(([u]) => u).find((u) => u.includes("sensor.community")) ?? "";
  expect(decodeURIComponent(url)).toMatch(/&type=DNMS \(Laerm\)$/);
});

it("rejects an unknown sensor before acquiring upstream data", async () => {
  const { body, reply, fetch } = await readStations([], "unknown");
  expect(reply.status).toHaveBeenCalledWith(400);
  expect(body).toEqual({ error: "Invalid sensor type" });
  expect(fetch).not.toHaveBeenCalled();
});
