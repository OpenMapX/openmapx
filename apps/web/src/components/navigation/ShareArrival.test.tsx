import { useNavigationStore } from "@openmapx/core";
import type { SharedLink } from "@openmapx/core/navigation";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
const account = vi.hoisted(() => ({
  user: { id: "me" } as { id: string } | null,
  /** The account as the auth client knows it, before React has rendered a change. */
  settled: "me" as string | null | undefined,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: account.user && { user: account.user }, isPending: false }),
}));
vi.mock("@/lib/navigation/trip/tripOwner", () => ({ settledOwner: () => account.settled }));
const runtime = vi.hoisted(() => ({
  state: "browser",
  isInstalledShell: false,
  handshake: null as { capabilities: { tripSharing?: boolean } } | null,
  commands: null as unknown,
}));
vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => ({ ...runtime }),
}));

import { useNavRecordingStore } from "@/lib/navigation/navRecordingStore";
import { useNavSimStore } from "@/lib/navigation/navSimStore";
import { ArrivalShareGuard, endedByPage } from "@/lib/navigation/trip/ArrivalShareGuard";
import { TripCommands } from "@/lib/navigation/trip/tripCommands";
import { ArrivalSharedSign, ShareArrival, ShareArrivalRow } from "./ShareArrival";

const KEY = "the-key-that-writes-1";
const TOKEN = "the-token-that-reads-1";
const CREATE = "POST /api/shares/trips";
const STOP = `DELETE /api/shares/trips/${TOKEN}`;
const END = "POST /api/shares/trips/progress";

/** The session of the trip, which shows the page that it is shared. */
const session = vi.fn();
interface Call {
  route: string;
  user: string | null;
  credentials: RequestCredentials;
  body: unknown;
}
const calls: Call[] = [];
const routes = () => calls.map(({ route }) => route);
/** How the server answers instead of doing what it is asked. */
let refusing: Record<string, number> = {};
/** What happens while the server makes or ends the link. */
let meanwhile: () => void | Promise<void> = () => {};

const showing = (token: string | null, more = {}) =>
  act(async () =>
    useNavigationStore.setState({
      tripSessionId: "trip-1",
      kind: "ground",
      status: "navigating",
      sharing: token ? { token, ownerId: "me" } : null,
      ...more,
    }),
  );
const button = (name: string) => screen.getByRole("button", { name });
let client = createTestQueryClient();
const pageOf = () => {
  const page = createTestQueryClient();
  client = page;
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={page}>{children}</QueryClientProvider>
  );
};
/** Presses a button, and waits until the page has done what it asks for. */
const press = async (name: string) => {
  fireEvent.click(button(name));
  await waitFor(() => expect(client.isMutating()).toBe(0));
};
const openDialog = (onOpen = () => {}) =>
  render(<ShareArrival open onOpen={onOpen} onClose={() => {}} />, { wrapper: pageOf() });

beforeEach(async () => {
  Object.assign(account, { user: { id: "me" }, settled: "me" });
  Object.assign(runtime, {
    state: "browser",
    isInstalledShell: false,
    handshake: null,
    commands: new TripCommands(
      { request: session },
      () => useNavigationStore.getState().tripSessionId,
    ),
  });
  endedByPage.token = null;
  useNavSimStore.setState({ enabled: false });
  useNavRecordingStore.setState({ replay: null });
  session.mockReset().mockImplementation(async (_type, change) => {
    const { token, ownerId } = (change.sharing ?? {}) as Partial<SharedLink>;
    useNavigationStore.setState({ sharing: token && ownerId ? { token, ownerId } : null });
    return { type: "session.updated", payload: {} };
  });
  calls.length = 0;
  refusing = {};
  meanwhile = () => {};
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const route = `${init.method} ${new URL(url).pathname}`;
    calls.push({
      route,
      user: new Headers(init.headers).get("x-openmapx-expected-user"),
      credentials: init.credentials ?? "same-origin",
      body: init.body && JSON.parse(String(init.body)),
    });
    if (route !== END) await meanwhile();
    if (refusing[route]) return Response.json({ error: "refused" }, { status: refusing[route] });
    return Response.json(route === CREATE ? { publishKey: KEY, token: TOKEN } : { ok: true }, {
      status: route === CREATE ? 201 : 200,
      headers:
        route === END
          ? { "cache-control": "no-store" }
          : { "cache-control": "private, no-store", pragma: "no-cache", vary: "Cookie" },
    });
  });
  await showing(null);
});

describe("the row of the menu", () => {
  const isOffered = () => {
    const { unmount } = render(<ShareArrivalRow onClick={() => {}} />);
    const offered = screen.queryByText("Share arrival") !== null;
    unmount();
    return offered;
  };

  it("is there for an account on a real trip", () => {
    expect(isOffered()).toBe(true);
    account.user = null;
    expect(isOffered()).toBe(false);
  });

  it("is not there for a simulated or replayed trip", () => {
    useNavSimStore.setState({ enabled: true });
    expect(isOffered()).toBe(false);
    // Only drives are simulated.
    useNavigationStore.setState({ kind: "transit" });
    expect(isOffered()).toBe(true);
    useNavRecordingStore.setState({ replay: new AbortController() });
    expect(isOffered()).toBe(false);
  });

  it("is not there in an app that is too old for it", () => {
    Object.assign(runtime, { isInstalledShell: true, handshake: { capabilities: {} } });
    expect(isOffered()).toBe(false);
    runtime.handshake = { capabilities: { tripSharing: true } };
    expect(isOffered()).toBe(true);
  });

  it("says that the arrival is shared, as does the sign that needs no menu", async () => {
    const { container } = render(<ArrivalSharedSign />);
    expect(container).toBeEmptyDOMElement();
    await showing("link");
    expect(screen.getByTitle("Your arrival is being shared")).toBeInTheDocument();
    render(<ShareArrivalRow onClick={() => {}} />);
    expect(button("Your arrival is being shared")).toBeInTheDocument();
  });
});

describe("the dialog", () => {
  const ended = {
    route: END,
    user: null,
    credentials: "omit",
    body: { publishKey: KEY, revision: 0, progress: { status: "ended" } },
  };

  it("makes a link, and gives the key to the session of the trip and to nobody else", async () => {
    openDialog();
    expect(screen.getByText(/how you travel.*for up to an hour/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop sharing" })).toBeNull();
    await press("Create link");
    expect(calls).toMatchObject([{ route: CREATE, user: "me" }]);
    expect(session).toHaveBeenCalledExactlyOnceWith(
      "sharing.update",
      { action: "start", sharing: { publishKey: KEY, token: TOKEN, ownerId: "me" } },
      { sessionId: "trip-1" },
    );
    expect(JSON.stringify([endedByPage, useNavigationStore.getState()])).not.toContain(KEY);
    expect(screen.getByRole("textbox")).toHaveValue(`${window.location.origin}/s/${TOKEN}`);
    expect(screen.queryByText(/won't be shown again/)).toBeNull();
  });

  it("makes one link when it is asked again while the first is still made", async () => {
    let made = () => {};
    meanwhile = () => new Promise<void>((resolve) => (made = resolve));
    const wrapper = pageOf();
    const dialog = <ShareArrival open onOpen={() => {}} onClose={() => {}} />;
    const { unmount } = render(dialog, { wrapper });
    fireEvent.click(button("Create link"));
    await waitFor(() => expect(routes()).toEqual([CREATE]));
    unmount();
    render(dialog, { wrapper });
    fireEvent.click(button("Create link"));
    made();
    await waitFor(() => expect(screen.getByRole("textbox")).toBeInTheDocument());
    expect(routes()).toEqual([CREATE]);
  });

  it.each([
    ["another account has signed in", () => Object.assign(account, { settled: "somebody else" })],
    ["the account is asked again", () => Object.assign(account, { settled: undefined })],
    ["another trip has begun", () => useNavigationStore.setState({ tripSessionId: "trip-2" })],
  ])("ends the share at once when %s meanwhile", async (_why, change) => {
    meanwhile = change;
    openDialog();
    await press("Create link");
    expect(session).not.toHaveBeenCalled();
    expect(calls.slice(1)).toEqual([ended]);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not create the link");
  });

  it("ends the share when the session does not take it", async () => {
    session.mockRejectedValue(new Error("refused"));
    openDialog();
    await press("Create link");
    expect(calls.slice(1)).toEqual([ended]);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not create the link");
  });

  it("says that the server makes no link", async () => {
    refusing[CREATE] = 503;
    openDialog();
    await press("Create link");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not create the link");
    expect(routes()).toEqual([CREATE]);
    expect(session).not.toHaveBeenCalled();
  });

  const end = { action: "end", token: TOKEN };
  const told = () => session.mock.calls.map(([, change]) => change);
  const lost = () => screen.queryByText("Your arrival is no longer shared.");

  it.each([
    ["ends the share that it shows in the session and on the server", 0],
    ["has nothing left to stop when the server does not know the share", 404],
  ])("%s", async (_what, status) => {
    refusing[STOP] = status;
    await showing(TOKEN);
    openDialog();
    await press("Stop sharing");
    expect(calls).toMatchObject([{ route: STOP, user: "me" }]);
    expect(told()).toEqual([end]);
    expect(button("Create link")).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(lost()).toBeNull();
  });

  it("has the session send nothing more while the server is still asked", async () => {
    let answer = () => {};
    meanwhile = () => new Promise<void>((resolve) => (answer = resolve));
    await showing(TOKEN);
    openDialog();
    fireEvent.click(button("Stop sharing"));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(told()).toEqual([end]);
    expect(button("Create link")).toBeDisabled();
    answer();
    await waitFor(() => expect(button("Create link")).toBeEnabled());
  });

  it("says that the last position can still be seen when only the session has stopped", async () => {
    refusing[STOP] = 503;
    await showing(TOKEN);
    openDialog();
    await press("Stop sharing");
    expect(told()).toEqual([end]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /device has stopped sharing.*last position for up to an hour/,
    );
    expect(lost()).toBeNull();

    refusing = {};
    await press("Retry");
    expect(routes()).toEqual([STOP, STOP]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is content with the server when the session cannot be reached", async () => {
    session.mockRejectedValue(new Error("no bridge"));
    await showing(TOKEN);
    openDialog();
    await press("Stop sharing");
    expect(routes()).toEqual([STOP]);
    expect(screen.queryByRole("alert")).toBeNull();
    // The server refuses the next update, and the session forgets the share.
    await showing(null);
    expect(lost()).toBeNull();
  });

  it("goes on sharing, and says so, while neither the session nor the server ends it", async () => {
    refusing[STOP] = 503;
    session.mockRejectedValue(new Error("no bridge"));
    await showing(TOKEN);
    openDialog();
    await press("Stop sharing");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not stop sharing");
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    // A later loss of this share is news again.
    expect(endedByPage.token).toBeNull();
  });
});

describe("the link of somebody who was signed in before", () => {
  const theirs = { sharing: { token: "their-link", ownerId: "you" } };

  it("is shown to nobody else", async () => {
    await showing("their-link", theirs);
    render(<ArrivalSharedSign />);
    render(<ShareArrivalRow onClick={() => {}} />);
    openDialog();
    expect(screen.queryByTitle("Your arrival is being shared")).toBeNull();
    // The row of the menu and the title of the dialog.
    expect(screen.getAllByText("Share arrival")).toHaveLength(2);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop sharing" })).toBeNull();
  });

  it("ends before the trip gets a new one", async () => {
    await showing("their-link", theirs);
    openDialog();
    await press("Create link");
    expect(session.mock.calls.map(([, { action, token }]) => [action, token])).toEqual([
      ["end", "their-link"],
      ["start", undefined],
    ]);
    expect(screen.getByRole("textbox")).toHaveValue(`${window.location.origin}/s/${TOKEN}`);
  });

  it("prevents a new one as long as it cannot be ended", async () => {
    await showing("their-link", theirs);
    session.mockRejectedValue(new Error("refused"));
    openDialog();
    await press("Create link");
    expect(calls).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not create the link");
  });
});

describe("a share that ended without the traveller", () => {
  const lost = () => screen.queryByText("Your arrival is no longer shared.");
  const watch = (onOpen = () => {}) =>
    render(<ShareArrival open={false} onOpen={onOpen} onClose={() => {}} />);

  it("is reported, and can be made again", async () => {
    await showing("link");
    const onOpen = vi.fn();
    watch(onOpen);
    await showing(null);
    expect(lost()).toBeInTheDocument();
    await press("Share again");
    expect(onOpen).toHaveBeenCalled();
    await waitFor(() => expect(lost()).toBeNull());
  });

  it("is reported when the server takes no more news from this version of the app", async () => {
    await showing("link");
    watch();
    await showing("link", { sharing: { token: "link", ownerId: "me", updateRequired: true } });
    expect(screen.getByRole("alert")).toHaveTextContent(/no longer updated.*update the app/);
    expect(screen.queryByRole("button", { name: "Share again" })).toBeNull();
  });

  it.each([
    ["the page itself ended", () => Object.assign(endedByPage, { token: "link" }), {}],
    ["belonged to the trip before", () => {}, { tripSessionId: "trip-2" }],
    ["ended after the arrival", () => {}, { status: "arrived" }],
  ])("is not reported when it %s", async (_why, prepare, more) => {
    await showing("link");
    watch();
    prepare();
    await showing(null, more);
    expect(lost()).toBeNull();
  });
});

describe("the account that shared the trip", () => {
  let page: ReturnType<typeof render>;
  const withOwner = (owner: string | null | undefined) =>
    act(async () => {
      account.settled = owner;
      page.rerender(<ArrivalShareGuard />);
    });
  const told = () => session.mock.calls.map(([, change]) => change);
  const end = { action: "end", token: "link" };

  beforeEach(async () => {
    await showing("link");
    session.mockRejectedValue(new Error("refused"));
    page = render(<ArrivalShareGuard />);
  });

  it("goes on sharing it, also while the account is asked again", async () => {
    await withOwner(undefined);
    await withOwner("me");
    expect(told()).toEqual([]);
  });

  it.each([
    ["another account", "somebody else"],
    ["nobody", null],
  ])("shares it no more, while the trip goes on, when %s is signed in", async (_who, owner) => {
    await withOwner(owner);
    expect(told()).toEqual([end]);
    expect(endedByPage.token).toBe("link");
  });

  it("is ended again and again while the session refuses, until the share is gone", async () => {
    vi.useFakeTimers();
    try {
      await withOwner("somebody else");
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(told()).toEqual([end, end]);
      await showing(null);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(told()).toEqual([end, end]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is known after a reload", async () => {
    page.unmount();
    account.settled = "somebody else";
    await act(async () => render(<ArrivalShareGuard />));
    expect(told()).toEqual([end]);
  });

  it("is compared once the app can hear of it, and then once", async () => {
    runtime.state = "negotiating";
    await withOwner("somebody else");
    expect(told()).toEqual([]);
    runtime.state = "native-compatible";
    await withOwner("somebody else");
    await withOwner("somebody else");
    expect(told()).toEqual([end]);
  });

  it("has nothing to end for a trip that is not shared", async () => {
    await showing(null);
    await withOwner("somebody else");
    expect(told()).toEqual([]);
  });
});
