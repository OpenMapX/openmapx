import { useMapStore, useSearchStore } from "@openmapx/core";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAccountSettingsStore } from "@/stores/accountSettingsStore";
import { act, render, screen } from "@/test";

type SessionState = { data: unknown; isPending: boolean; error?: unknown };
const sessionState: { current: SessionState } = { current: { data: null, isPending: false } };
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSession: () => sessionState.current,
}));

const { SessionAuthorityBoundary, useSettledSessionAuthority } = await import(
  "./SessionAuthorityBoundary"
);

function signedInSession(userId: string, sessionId: string) {
  return {
    user: { id: userId, name: `User ${userId}`, email: `${userId}@example.test` },
    session: { id: sessionId },
  };
}

function AuthorityConsumer() {
  const { authorityKey, data, isPending } = useSettledSessionAuthority();
  return (
    <div data-testid="authority-consumer">
      {data?.user.id ?? "signed-out"}:{authorityKey ?? "anonymous"}:{String(isPending)}
    </div>
  );
}

afterEach(() => {
  sessionState.current = { data: null, isPending: false };
  act(() => useAccountSettingsStore.getState().close());
});

describe("SessionAuthorityBoundary", () => {
  it("keeps the public tree available while the initial session lookup is pending", () => {
    sessionState.current = { data: null, isPending: true };

    render(
      <SessionAuthorityBoundary>
        <AuthorityConsumer />
      </SessionAuthorityBoundary>,
    );

    expect(screen.getByTestId("authority-consumer")).toHaveTextContent("signed-out:anonymous:true");
  });

  it("exposes the exact user and session authority", () => {
    sessionState.current = { data: signedInSession("user-a", "session-a"), isPending: false };

    render(
      <SessionAuthorityBoundary>
        <AuthorityConsumer />
      </SessionAuthorityBoundary>,
    );

    expect(screen.getByTestId("authority-consumer")).toHaveTextContent(
      'user-a:["user-a","session-a"]:false',
    );
  });

  it("hides a signed-in tree while its session refresh is pending", () => {
    sessionState.current = { data: signedInSession("user-a", "session-a"), isPending: true };

    render(
      <SessionAuthorityBoundary>
        <AuthorityConsumer />
      </SessionAuthorityBoundary>,
    );

    expect(screen.queryByTestId("authority-consumer")).toBeNull();
  });

  it("keeps the previous account hidden if a refresh drops session data while pending", () => {
    sessionState.current = { data: signedInSession("user-a", "session-a"), isPending: false };
    const tree = () => (
      <SessionAuthorityBoundary>
        <AuthorityConsumer />
      </SessionAuthorityBoundary>
    );
    const view = render(tree());
    sessionState.current = { data: null, isPending: true };
    view.rerender(tree());
    expect(screen.queryByTestId("authority-consumer")).toBeNull();
    sessionState.current = { data: null, isPending: false };
    view.rerender(tree());
    expect(screen.getByTestId("authority-consumer")).toHaveTextContent(
      "signed-out:anonymous:false",
    );
  });

  it("remounts consumers and closes private UI when authority changes", () => {
    let nextMount = 0;
    function MountTrackedConsumer() {
      const [mount] = useState(() => ++nextMount);
      const { data } = useSettledSessionAuthority();
      return <div data-testid="tracked">{`${data?.user.id}:${mount}`}</div>;
    }

    sessionState.current = { data: signedInSession("user-a", "session-a"), isPending: false };
    const view = render(
      <SessionAuthorityBoundary>
        <MountTrackedConsumer />
      </SessionAuthorityBoundary>,
    );
    expect(screen.getByTestId("tracked")).toHaveTextContent("user-a:1");
    act(() => useAccountSettingsStore.getState().show("timeline"));

    sessionState.current = { data: signedInSession("user-b", "session-b"), isPending: false };
    view.rerender(
      <SessionAuthorityBoundary>
        <MountTrackedConsumer />
      </SessionAuthorityBoundary>,
    );

    expect(screen.getByTestId("tracked")).toHaveTextContent("user-b:2");
    expect(useAccountSettingsStore.getState()).toMatchObject({ open: false, section: null });
  });

  it("fails closed for a malformed signed-in session", () => {
    sessionState.current = {
      data: { user: { id: "user-a" }, session: { id: "" } },
      isPending: false,
    };

    render(
      <SessionAuthorityBoundary>
        <AuthorityConsumer />
      </SessionAuthorityBoundary>,
    );

    expect(screen.queryByTestId("authority-consumer")).toBeNull();
  });
});

it("keeps an incoming map link when the first session lookup settles", () => {
  window.history.replaceState(null, "", "/?map=50,6,14&panel=place&place=style-poi:1");
  const incoming = window.location.href;
  sessionState.current = { data: null, isPending: true };
  const tree = () => (
    <SessionAuthorityBoundary>
      <AuthorityConsumer />
    </SessionAuthorityBoundary>
  );
  const view = render(tree());
  sessionState.current = { data: null, isPending: false };
  view.rerender(tree());
  expect(window.location.href).toBe(incoming);
  window.history.replaceState(null, "", "/");
});

describe("the open map and search", () => {
  const signedOut = { data: null, isPending: false };
  const pending = { data: null, isPending: true };
  const unanswered = { data: null, isPending: false, error: { status: 0 } };
  const signedIn = { data: signedInSession("user-a", "session-a"), isPending: false };

  /** Goes through the states and says how often the page was mounted and what it still shows. */
  function pass(...states: SessionState[]) {
    let mounts = 0;
    function Page() {
      useState(() => ++mounts);
      return null;
    }
    const tree = () => (
      <SessionAuthorityBoundary>
        <Page />
      </SessionAuthorityBoundary>
    );
    sessionState.current = states[0] ?? signedOut;
    const view = render(tree());
    act(() => {
      useSearchStore.getState().setQuery("Bahnhof");
      useMapStore.getState().setViewport({ center: [6, 50], zoom: 14 });
    });
    for (const state of states.slice(1)) {
      sessionState.current = state;
      view.rerender(tree());
    }
    return { mounts, query: useSearchStore.getState().query, zoom: useMapStore.getState().zoom };
  }

  afterEach(() => {
    act(() => {
      useSearchStore.getState().reset();
      useMapStore.setState(useMapStore.getInitialState());
    });
  });

  it.each([
    ["the first lookup finds nobody signed in", [pending, signedOut]],
    ["a later lookup gets no answer", [signedOut, pending, unanswered, pending, signedOut]],
    ["the page starts without a connection", [pending, unanswered, pending, signedOut]],
  ])("stay as they are when %s", (_when, states) => {
    expect(pass(...states)).toEqual({ mounts: 1, query: "Bahnhof", zoom: 14 });
  });

  it("stay when the first answer names an account, after a failed lookup too", () => {
    expect(pass(pending, unanswered, pending, signedIn)).toEqual({
      mounts: 2,
      query: "Bahnhof",
      zoom: 14,
    });
  });

  it("stay with an account whose lookup got no answer", () => {
    expect(pass(signedIn, { ...signedIn, error: { status: 0 } }, signedIn)).toEqual({
      mounts: 1,
      query: "Bahnhof",
      zoom: 14,
    });
  });

  it("go with an account that is no longer known", () => {
    expect(pass(signedIn, unanswered)).toMatchObject({ mounts: 2, query: "" });
  });
});
