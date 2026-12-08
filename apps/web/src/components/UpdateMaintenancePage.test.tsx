import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvProvider } from "@/integration-api/runtime/EnvProvider";
import type { ClientEnv } from "@/integration-api/runtime/env";
import { UpdateMaintenanceGate, UpdateMaintenancePage } from "./UpdateMaintenancePage";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const API_URL = "https://maps.example.test";

type Answer = { status: number; body?: unknown } | "network-error";

let apiAnswer: Answer = { status: 200, body: { services: [] } };
let statusAnswer: Answer = { status: 200, body: { version: 1, state: "none" } };
const requests: Array<{ url: string; init?: RequestInit }> = [];

function respond(answer: Answer): Promise<Response> {
  if (answer === "network-error") return Promise.reject(new TypeError("Failed to fetch"));
  return Promise.resolve(
    new Response(answer.body === undefined ? "Bad Gateway" : JSON.stringify(answer.body), {
      status: answer.status,
    }),
  );
}

function stubFetch(): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, ...(init ? { init } : {}) });
    if (url === `${API_URL}/api/status`) return respond(apiAnswer);
    if (url === "/update-status") return respond(statusAnswer);
    return Promise.reject(new TypeError(`Unexpected request ${url}`));
  });
}

const apiDown = () => {
  apiAnswer = "network-error";
};
const apiAnswers = (status: number) => {
  apiAnswer = { status };
};
const apiUp = () => {
  apiAnswer = { status: 200, body: { services: [] } };
};
const status = (fields: Record<string, unknown>) => {
  statusAnswer = { status: 200, body: { version: 1, toRelease: null, ...fields } };
};

function withEnv(children: ReactNode) {
  const env: ClientEnv = {
    apiUrl: API_URL,
    mapStyleUrl: "",
    tilesUrl: "",
    styleProvider: "openmapx",
    trafficTileUrlTemplate: "",
    cyclOsmTileUrlTemplate: "",
    terrainDemTilejsonUrl: "",
    terrainDemTileUrlTemplate: "",
    terrainDemEncoding: "mapbox",
    terrainContourMode: "vector",
    terrainContourTilejsonUrl: "",
    terrainAttributionName: "",
    terrainAttributionUrl: "",
    martinBaseUrl: "",
    streetDetailTilesUrl: "",
  };
  return <EnvProvider config={env}>{children}</EnvProvider>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  requests.length = 0;
  apiUp();
  statusAnswer = { status: 200, body: { version: 1, state: "none" } };
});

const FAILED =
  "The update to v1.1.0 did not complete. An administrator must run `openmapx update status` on the host.";
const UPDATING = "Updating to v1.1.0; back shortly.";

describe("UpdateMaintenanceGate", () => {
  it.each([
    ["a failed connection", apiDown],
    ["an answer 502", () => apiAnswers(502)],
    ["an answer 503", () => apiAnswers(503)],
    ["an answer 504", () => apiAnswers(504)],
  ])("shows the failed sentence on %s", async (_, setup) => {
    setup();
    status({ state: "failed", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    expect(await screen.findByText(FAILED)).toBeVisible();
    expect(screen.queryByText("app")).toBeNull();
  });

  it("shows the updating sentence when a known route answers 404", async () => {
    apiAnswers(404);
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div />}</UpdateMaintenanceGate>));
    expect(await screen.findByText(UPDATING)).toBeVisible();
  });

  it("renders the app normally when the API answers", async () => {
    apiUp();
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    expect(await screen.findByText("app")).toBeVisible();
    await act(async () => {});
    expect(requests.map((request) => request.url)).toEqual([`${API_URL}/api/status`]);
    expect(screen.queryByText(UPDATING)).toBeNull();
  });

  it.each([
    ["reports no update", () => status({ state: "none" })],
    [
      "cannot be read",
      () => {
        statusAnswer = "network-error";
      },
    ],
    [
      "is not a status",
      () => {
        statusAnswer = { status: 200, body: { version: 1, state: 7 } };
      },
    ],
  ])("renders the app while the API is down when the status %s", async (_, setup) => {
    apiDown();
    setup();
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await act(async () => {});
    await act(async () => {});
    expect(requests.map((request) => request.url)).toEqual([
      `${API_URL}/api/status`,
      "/update-status",
    ]);
    expect(screen.getByText("app")).toBeVisible();
  });

  it("asks past every cache", async () => {
    apiDown();
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div />}</UpdateMaintenanceGate>));
    await screen.findByText(UPDATING);
    expect(requests.map((request) => request.init?.cache)).toEqual(["no-store", "no-store"]);
  });

  it("reloads the page once the API answers again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onApiBack = vi.fn();
    apiDown();
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate onApiBack={onApiBack}>{<div />}</UpdateMaintenanceGate>));
    await screen.findByText(UPDATING);
    apiUp();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(onApiBack).toHaveBeenCalledTimes(1);
  });
});

describe("UpdateMaintenancePage", () => {
  it.each([
    ["updating", "Updating; back shortly."],
    [
      "failed",
      "The update did not complete. An administrator must run `openmapx update status` on the host.",
    ],
  ] as const)("names no release when the status has none (%s)", (state, sentence) => {
    render(<UpdateMaintenancePage state={state} toRelease={null} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(sentence);
  });

  it("announces the updating state politely and the failure as an alert", () => {
    const { unmount } = render(<UpdateMaintenancePage state="updating" toRelease="v1.1.0" />);
    expect(screen.getByRole("status")).toHaveTextContent(UPDATING);
    unmount();
    render(<UpdateMaintenancePage state="failed" toRelease="v1.1.0" />);
    expect(screen.getByRole("alert")).toHaveTextContent(FAILED);
  });
});
