import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvProvider } from "@/integration-api/runtime/EnvProvider";
import type { ClientEnv } from "@/integration-api/runtime/env";
import { API_ANSWER_TIMEOUT_MS, reportApiError } from "@/lib/updateMaintenance";
import {
  BACKGROUND_CHECK_MS,
  UpdateMaintenanceGate,
  UpdateMaintenancePage,
} from "./UpdateMaintenancePage";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

it("accepts only HTTP error statuses as fixture overrides", async () => {
  const { fixtureApiStatus } = await import("../../e2e/fixtureApiStatus.mts");
  expect(fixtureApiStatus(undefined)).toBeUndefined();
  expect(fixtureApiStatus("")).toBeUndefined();
  for (const status of ["400", "502", "599"]) expect(fixtureApiStatus(status)).toBe(Number(status));
  for (const invalid of ["399", "600", "502x", "5e2"]) {
    expect(() => fixtureApiStatus(invalid)).toThrow(/FIXTURE_API_STATUS/);
  }
});

const API_URL = "https://maps.example.test";

type Answer = { status: number; body?: unknown } | "network-error" | "no-answer";

let apiAnswer: Answer = { status: 200, body: { services: [] } };
let statusAnswer: Answer = { status: 200, body: { version: 1, state: "none" } };
const requests: Array<{ url: string; init?: RequestInit }> = [];

/** A body answers as JSON, a missing body as a proxy's plain-text error page. */
function respond(answer: Answer, signal?: AbortSignal | null): Promise<Response> {
  if (answer === "network-error") return Promise.reject(new TypeError("Failed to fetch"));
  if (answer === "no-answer") {
    return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  }
  return Promise.resolve(
    answer.body === undefined
      ? new Response("Bad Gateway", {
          status: answer.status,
          headers: { "content-type": "text/plain" },
        })
      : new Response(JSON.stringify(answer.body), {
          status: answer.status,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
  );
}

function stubFetch(): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, ...(init ? { init } : {}) });
    if (url === `${API_URL}/api/status`) return respond(apiAnswer, init?.signal);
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

let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => visibility,
});

function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

/** Lets pending fetches and state updates settle. */
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) await act(async () => {});
}

const apiStatusRequests = () =>
  requests.filter((request) => request.url === `${API_URL}/api/status`).length;

afterEach(() => {
  visibility = "visible";
  document.title = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
  requests.length = 0;
  apiUp();
  statusAnswer = { status: 200, body: { version: 1, state: "none" } };
});

const FAILED =
  "The update to v1.1.0 did not complete. An administrator must run “openmapx update status” on the host.";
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

  it.each([
    ["503", 503],
    ["502", 502],
    ["504", 504],
  ])("renders the app when the API itself answers %s with its status", async (_, code) => {
    apiAnswer = { status: code, body: { unavailable: true, stale: true, services: [] } };
    status({ state: "failed", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await settle();
    expect(requests.map((request) => request.url)).toEqual([`${API_URL}/api/status`]);
    expect(screen.getByText("app")).toBeVisible();
  });

  it("counts a JSON gateway answer that is not the API's status as down", async () => {
    apiAnswer = { status: 503, body: { message: "Service Unavailable" } };
    status({ state: "failed", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    expect(await screen.findByText(FAILED)).toBeVisible();
  });

  it("counts an API that does not answer in time as down", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiAnswer = "no-answer";
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await settle();
    expect(screen.getByText("app")).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(API_ANSWER_TIMEOUT_MS);
    });
    expect(await screen.findByText(UPDATING)).toBeVisible();
  });

  it("switches an open app to the page when the API stops answering", async () => {
    vi.useFakeTimers();
    apiUp();
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await settle();
    expect(apiStatusRequests()).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_CHECK_MS);
    });
    expect(apiStatusRequests()).toBe(2);
    expect(screen.getByText("app")).toBeVisible();

    apiDown();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_CHECK_MS);
    });
    expect(screen.getByText(UPDATING)).toBeVisible();
    expect(screen.queryByText("app")).toBeNull();
  });

  it("does not check while the tab is hidden and checks again once it shows", async () => {
    vi.useFakeTimers();
    apiUp();
    status({ state: "updating", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await settle();
    expect(apiStatusRequests()).toBe(1);

    act(() => setVisibility("hidden"));
    apiDown();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * BACKGROUND_CHECK_MS);
    });
    expect(apiStatusRequests()).toBe(1);
    expect(screen.getByText("app")).toBeVisible();

    act(() => setVisibility("visible"));
    await settle();
    expect(apiStatusRequests()).toBe(2);
    expect(screen.getByText(UPDATING)).toBeVisible();
  });

  it("checks at once when an app request fails the way a stopped API makes it fail", async () => {
    vi.useFakeTimers();
    apiUp();
    status({ state: "failed", toRelease: "v1.1.0" });
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await settle();
    expect(apiStatusRequests()).toBe(1);

    apiAnswers(502);
    act(() => reportApiError(Object.assign(new Error("Bad Gateway"), { status: 502 })));
    await settle();
    expect(apiStatusRequests()).toBe(2);
    expect(screen.getByText(FAILED)).toBeVisible();
  });

  it("ignores programming errors and throttles repeated network failures", async () => {
    vi.useFakeTimers();
    apiUp();
    stubFetch();
    const { unmount } = render(withEnv(<UpdateMaintenanceGate>app</UpdateMaintenanceGate>));
    await settle();
    act(() => reportApiError(new TypeError("Cannot read properties of undefined")));
    await settle();
    expect(apiStatusRequests()).toBe(1);
    for (let i = 0; i < 2; i++) {
      act(() => reportApiError(new TypeError("Failed to fetch")));
      await settle();
    }
    expect(apiStatusRequests()).toBe(2);
    unmount();
    await vi.advanceTimersByTimeAsync(2 * BACKGROUND_CHECK_MS);
    act(() => reportApiError(new TypeError("Failed to fetch")));
    await settle();
    expect(apiStatusRequests()).toBe(2);
  });

  it("does not check for an ordinary failed request", async () => {
    vi.useFakeTimers();
    apiUp();
    stubFetch();
    render(withEnv(<UpdateMaintenanceGate>{<div>app</div>}</UpdateMaintenanceGate>));
    await settle();
    act(() => reportApiError(Object.assign(new Error("Not Found"), { status: 404 })));
    await settle();
    expect(apiStatusRequests()).toBe(1);
  });

  it("names the document after the sentence and moves focus to it", async () => {
    document.title = "OpenMapX";
    apiDown();
    status({ state: "failed", toRelease: "v1.1.0" });
    stubFetch();
    render(
      withEnv(
        <UpdateMaintenanceGate>
          <button type="button">app</button>
        </UpdateMaintenanceGate>,
      ),
    );
    screen.getByRole("button").focus();
    const heading = await screen.findByRole("heading", { level: 1 });
    await waitFor(() => {
      expect(document.title).toBe(FAILED);
      expect(heading).toHaveFocus();
    });
  });
});

describe("UpdateMaintenancePage", () => {
  it.each([
    ["updating", "Updating; back shortly."],
    [
      "failed",
      "The update did not complete. An administrator must run “openmapx update status” on the host.",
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
