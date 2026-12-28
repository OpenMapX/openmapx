import { de, en } from "@openmapx/i18n";
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("not found");
  },
}));
const map = vi.hoisted(() => vi.fn((_trip: unknown) => <div data-testid="map" />));
vi.mock("@/components/share/SharedMapView", () => ({ SharedMapView: map }));

import { SharedTripClient } from "./SharedTripClient";

const TOKEN = "the-token-that-reads-1";
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const iso = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();
const active = {
  type: "trip" as const,
  status: "active" as const,
  ownerName: "Alex",
  position: { lat: 50, lng: 8 },
  positionAt: iso(-10),
  destination: { lat: 51, lng: 9 },
  mode: "driving" as const,
  arrivalAt: iso(32 * 60),
};
const waiting = { type: "trip" as const, status: "waiting" as const, ownerName: "Alex" };
const arrived = {
  type: "trip" as const,
  status: "arrived" as const,
  ownerName: "Alex",
  arrivedAt: iso(0),
};
const ended = { type: "trip" as const, status: "ended" as const };

let answer: () => Response;
const fetched = vi.fn();
const answering = (body: unknown, status = 200) => {
  answer = () => Response.json(body, { status, headers: { "cache-control": "no-store" } });
};
const unreachable = () => {
  answer = () => {
    throw new TypeError("no connection");
  };
};
/** Lets time pass, and an answer that came in at its end reach the page. */
const pass = (seconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    await vi.advanceTimersByTimeAsync(1);
  });
const visible = (seen: boolean) => act(async () => focusManager.setFocused(seen));

/** Opens the page, which has nothing of the trip before the server has answered. */
async function open(trip: unknown = active, locale: "en" | "de" = "en") {
  if (trip) answering(trip);
  const { client, page } = show(locale);
  expect(screen.queryByRole("heading")).toBeNull();
  expect(screen.getByRole("status")).toHaveAccessibleName(
    (locale === "en" ? en : de).common.loading,
  );
  await pass(0);
  return { ...page, client };
}

function show(locale: "en" | "de", client = createTestQueryClient()) {
  const page = render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : de}
      timeZone="Europe/Berlin"
    >
      <QueryClientProvider client={client}>
        <SharedTripClient token={TOKEN} />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
  return { client, page };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  fetched.mockClear();
  map.mockClear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    fetched(new URL(url).pathname, init);
    return answer();
  });
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("what the page shows", () => {
  it("shows who is on the way, where, and when they arrive", async () => {
    await open();
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
    // The traveller is no place to choose, and a trip nothing to copy.
    expect(map.mock.calls[0]?.[0]).toEqual({
      points: [{ ...active.position, color: "#4285F4" }],
      destination: active.destination,
    });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("link", { name: "Open in OpenMapX" })).toHaveAttribute("href", "/");
    expect(screen.getByText(/Arrives at .*32.* \(32 min\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Last seen/)).toBeNull();
  });

  it("speaks German", async () => {
    await open(active, "de");
    expect(screen.getByRole("heading")).toHaveTextContent("Alex ist unterwegs");
    expect(screen.getByText(/Ankunft um .*32.*32 Min\./)).toBeInTheDocument();
  });

  it("waits for the first position", async () => {
    await open(waiting);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is sharing their arrival");
    expect(screen.queryByTestId("map")).toBeNull();
    answering(active);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
  });

  it("says when the position is old, and tells a screen reader nothing else in between", async () => {
    await open();
    const status = screen.getByRole("status");
    const before = status.textContent;
    await pass(60);
    expect(status.textContent).toBe(before);
    expect(status).not.toHaveTextContent("Arrives");
    await pass(80);
    expect(status).toHaveTextContent(/Last seen at .*59/);
  });

  it("announces no arrival that has passed or that nobody has confirmed for a while", async () => {
    await open({ ...active, arrivalAt: iso(30) });
    expect(screen.getByText(/Arrives at/)).toBeInTheDocument();
    await pass(40);
    expect(screen.getByText(/Arrival was expected at .*00/)).toBeInTheDocument();
    expect(screen.queryByText(/Arrives at|Last seen/)).toBeNull();
    cleanup();
    await open({ ...active, positionAt: iso(-600) });
    expect(screen.getByText(/Arrival was expected at .*32/)).toBeInTheDocument();
    expect(screen.queryByText(/Arrives at/)).toBeNull();
  });

  it("says that the arrival time is not known", async () => {
    await open({ ...active, arrivalAt: null });
    expect(screen.getByText("The arrival time is not known.")).toBeInTheDocument();
  });

  it("shows neither a map nor a name once it is over", async () => {
    await open();
    answering(arrived);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex has arrived");
    expect(screen.queryByTestId("map")).toBeNull();
    answering(ended);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("This arrival is no longer shared");
    expect(screen.queryByText(/Alex/)).toBeNull();
  });
});

describe("asking for news", () => {
  it("asks every 20 seconds while the page is seen, and at once when it is seen again", async () => {
    await open();
    expect(fetched).toHaveBeenCalledTimes(1);
    await pass(20);
    await pass(20);
    expect(fetched).toHaveBeenCalledTimes(3);
    await visible(false);
    await pass(300);
    expect(fetched).toHaveBeenCalledTimes(3);
    await visible(true);
    expect(fetched).toHaveBeenCalledTimes(4);
  });

  it("asks without the cookies of the viewer and without a cache", async () => {
    await open();
    expect(fetched).toHaveBeenCalledExactlyOnceWith(
      `/api/shares/resolve/${TOKEN}`,
      expect.objectContaining({ credentials: "omit", cache: "no-store" }),
    );
  });

  it("asks no more once the trip is over", async () => {
    await open();
    answering(ended);
    await pass(20);
    await pass(300);
    await visible(false);
    await visible(true);
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("goes on after an arrival while it can still be undone", async () => {
    await open(arrived);
    await pass(100);
    answering(active);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
    answering({ ...arrived, arrivedAt: new Date().toISOString() });
    await pass(200);
    fetched.mockClear();
    await pass(300);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("measures that time by its own clock, which may be ahead of the traveller's", async () => {
    await open({ ...arrived, arrivedAt: iso(-180) });
    await pass(100);
    answering(active);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
  });

  it("asks again about an arrival that it did not hear of itself", async () => {
    const client = createTestQueryClient();
    client.setQueryData(["shared-trip", TOKEN], arrived);
    show("en", client);
    answering(active);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
  });

  it("asks once more after a long sleep that began before the arrival was final", async () => {
    await open(arrived);
    await visible(false);
    await pass(3600);
    answering(active);
    await visible(true);
    await pass(0);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
  });

  it("keeps what it knows while the server cannot be reached, and says so", async () => {
    await open();
    unreachable();
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
    expect(screen.getByText(en.common.refreshFailed)).toBeInTheDocument();
    answering(active);
    await pass(20);
    expect(screen.queryByText(en.common.refreshFailed)).toBeNull();
  });

  it("goes on asking when the first answer does not come", async () => {
    unreachable();
    await open(null);
    expect(screen.getByRole("button", { name: en.common.retry })).toBeInTheDocument();
    answering(active);
    await pass(20);
    expect(screen.getByRole("heading")).toHaveTextContent("Alex is on the way");
  });

  it("answers like any other dead link when the share is gone", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    await open();
    answering({ error: "Not found" }, 404);
    await expect(pass(20)).rejects.toThrow("not found");
    reported.mockRestore();
  });

  it("keeps nothing of the trip once the page is left", async () => {
    const { client, unmount } = await open();
    expect(client.getQueryCache().getAll()).toHaveLength(1);
    unmount();
    await pass(1);
    expect(client.getQueryCache().getAll()).toEqual([]);
  });
});
