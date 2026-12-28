// @vitest-environment jsdom

import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createQueryWrapper,
  fireEvent,
  nth,
  render,
  screen,
  userEvent,
  waitFor,
} from "@/test";

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { AppLogViewer } from "../AppLogViewer";

function makeEntries(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i,
    level: "info",
    source: "api",
    message: `entry ${i}`,
    time: 1700000000000 + i,
  }));
}

/** Latest request URL passed to fetch, as a URL object. */
function lastFetchUrl(): URL {
  const [url] = nth(fetchMock.mock.calls, -1);
  assert(typeof url === "string", "fetch was not called with a URL string");
  return new URL(url);
}

beforeEach(() => {
  // Default: a full first page plus more total so a next page exists.
  fetchMock.mockImplementation(async () =>
    Response.json({ entries: makeEntries(100), total: 250, sources: ["api"] }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  fetchMock.mockReset();
});

describe("AppLogViewer", () => {
  it("sends limit + offset=0 on the first page and honors data.total", async () => {
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = lastFetchUrl();
    expect(url.pathname).toBe("/api/admin/logs");
    expect(url.searchParams.get("limit")).toBe("100");
    expect(url.searchParams.get("offset")).toBe("0");

    // TablePagination reflects the API-reported total (250), not the page size.
    await screen.findByText(/of 250/);
  });

  it("sends offset = page * rowsPerPage when the next page is requested", async () => {
    const user = userEvent.setup();
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const nextButton = await screen.findByRole("button", { name: /next page/i });
    await user.click(nextButton);

    await waitFor(() => expect(lastFetchUrl().searchParams.get("offset")).toBe("100"));
    expect(lastFetchUrl().searchParams.get("limit")).toBe("100");
  });

  it("resets to the first page (offset=0) when a filter changes", async () => {
    const user = userEvent.setup();
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    // Advance to page 2 first.
    const nextButton = await screen.findByRole("button", { name: /next page/i });
    await user.click(nextButton);
    await waitFor(() => expect(lastFetchUrl().searchParams.get("offset")).toBe("100"));

    // Changing the search field must reset offset back to 0.
    const searchBox = screen.getByPlaceholderText("Search…");
    await user.type(searchBox, "boom");

    await waitFor(() => {
      const url = lastFetchUrl();
      expect(url.searchParams.get("offset")).toBe("0");
      expect(url.searchParams.get("search")).toBe("boom");
    });
  });

  it("searches once typing pauses", async () => {
    vi.useFakeTimers();
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });
    const searches = () =>
      fetchMock.mock.calls.flatMap(([url]) => new URL(url).searchParams.getAll("search"));
    for (const value of ["bo", "boom"]) {
      fireEvent.change(screen.getByPlaceholderText("Search…"), { target: { value } });
      await act(() => vi.advanceTimersByTimeAsync(200));
    }
    expect(searches()).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(searches()).toEqual(["boom"]);
  });

  it("shows the date of stored lines, which can be weeks old", async () => {
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });
    const line = async () => (await screen.findByText("entry 0")).parentElement;
    expect(await line()).not.toHaveTextContent("2023");
    await userEvent.click(screen.getByRole("button", { name: "Stored warnings and errors" }));
    await waitFor(async () => expect(await line()).toHaveTextContent("2023"));
  });

  it("returns from another page to the newest line when auto-refresh resumes", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const user = userEvent.setup();
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });
    await screen.findByText("entry 0");
    await user.click(screen.getByRole("button", { name: "Pause auto-refresh" }));
    await user.click(screen.getByRole("button", { name: /next page/i }));
    await screen.findByText("entry 0");
    expect(lastFetchUrl().searchParams.get("offset")).toBe("100");
    expect(scroll).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Resume auto-refresh" }));
    await waitFor(() => expect(lastFetchUrl().searchParams.get("offset")).toBe("0"));
    const target = scroll.mock.contexts[0] as Element;
    // Newest first: the target stands before the first line.
    expect(
      target.compareDocumentPosition(screen.getByText("entry 0")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    scroll.mockRestore();
  });

  it("reads the stored warnings and errors without polling once switched to them", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<AppLogViewer />, { wrapper: createQueryWrapper() });

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastFetchUrl().searchParams.get("store")).toBe("memory");
    // The memory ring polls every five seconds.
    const beforePoll = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(beforePoll));

    await user.click(screen.getByRole("button", { name: "Stored warnings and errors" }));
    await waitFor(() => expect(lastFetchUrl().searchParams.get("store")).toBe("stored"));
    const stored = lastFetchUrl();
    expect(stored.searchParams.get("offset")).toBe("0");
    // Stored rows are warnings and above, kept for days: no level or time filter at first.
    expect(stored.searchParams.get("level")).toBeNull();
    expect(stored.searchParams.get("since")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause auto-refresh" })).toBeNull();

    const afterSwitch = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock.mock.calls.length).toBe(afterSwitch);

    await user.click(screen.getByRole("button", { name: "Since last restart, all levels" }));
    await waitFor(() => expect(lastFetchUrl().searchParams.get("store")).toBe("memory"));
    expect(lastFetchUrl().searchParams.get("level")).toBe("info");
  });
});
