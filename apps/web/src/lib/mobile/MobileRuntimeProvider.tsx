"use client";

import { useNavigationStore } from "@openmapx/core";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DEEPLINK_OPEN_EVENT } from "@/lib/deepLink";
import { PageTripChannel } from "../navigation/trip/pageTripChannel";
import type { TripChannel } from "../navigation/trip/tripChannel";
import { TripCommands } from "../navigation/trip/tripCommands";
import { endTrip, showTrip } from "../navigation/trip/tripSnapshots";
import { BridgeClient, type HandshakeResult } from "./bridgeClient";
import { isInstalledShell, shellFeatureBoundary } from "./mobileShellEnvironment";
import {
  beginShellArchiveBridge,
  clearShellArchiveBridge,
  rejectShellArchiveBridge,
  resolveShellArchiveBridge,
} from "./nativeArchiveBridge";
import { applyNativeDeepLink, readNativeDeepLink } from "./nativeDeepLink";
import { setShellFileSave } from "./saveInApp";
import { lockShellViewport } from "./shellViewport";

/**
 * Whether the installed app surrounds this page, and how far the two have got
 * with each other. In the app the trip session runs outside the page, so
 * `negotiating`, `native-incompatible` and `native-error` all mean that no trip
 * can be started: they are not a licence to run one here.
 */
export type MobileRuntimeState =
  "browser" | "negotiating" | "native-compatible" | "native-incompatible" | "native-error";

export interface MobileRuntime {
  state: MobileRuntimeState;
  /** True from the first render inside the shell, whatever the bridge did. */
  isInstalledShell: boolean;
  features: ReturnType<typeof shellFeatureBoundary>;
  handshake: HandshakeResult | null;
  /** The app reported a trip under way that this page does not show yet. */
  awaitsTrip: boolean;
  client: BridgeClient | null;
  /** The only way to change the trip under way; null until the app can be reached. */
  commands: TripCommands | null;
  /** The trip session in this page; null in the installed app, which runs it. */
  pageTrip: PageTripChannel | null;
}

const BROWSER_RUNTIME: MobileRuntime = {
  state: "browser",
  isInstalledShell: false,
  features: shellFeatureBoundary({}),
  handshake: null,
  awaitsTrip: false,
  client: null,
  commands: null,
  pageTrip: null,
};

/** The trip shown, which every command names so that a stale one can be refused. */
const commandsOver = (channel: TripChannel) =>
  new TripCommands(channel, () => useNavigationStore.getState().tripSessionId);

/**
 * The trip session of this page. It outlives the provider, which is mounted
 * anew when the account changes: that must not end a trip under way.
 */
const pageTrip = new PageTripChannel({
  show: (snapshot) => showTrip(snapshot, () => void pageCommands.requestSnapshot()),
  ended: endTrip,
});
const pageCommands = commandsOver(pageTrip);

const MobileRuntimeContext = createContext<MobileRuntime>(BROWSER_RUNTIME);

export interface MobileRuntimeProviderProps {
  children: ReactNode;
  webBuildId: string;
  /** Injected for tests; production reads the real global scope. */
  scope?: unknown;
}

/**
 * Connects the page with its trip session: in a browser one it runs itself, in
 * the installed app the one behind the bridge, which it negotiates with once
 * per document. What the session publishes goes into the navigation store.
 *
 * The initial state is decided synchronously from the injected descriptor, not
 * from the handshake, because several feature guards read it on the first render
 * and must not see `browser` inside an installed app even for one frame.
 */
export function MobileRuntimeProvider({ children, webBuildId, scope }: MobileRuntimeProviderProps) {
  const inShell = useMemo(() => isInstalledShell(scope ?? globalThis), [scope]);
  const [state, setState] = useState<MobileRuntimeState>(inShell ? "negotiating" : "browser");
  const [handshake, setHandshake] = useState<HandshakeResult | null>(null);
  const [awaitsTrip, setAwaitsTrip] = useState(false);
  const clientRef = useRef<BridgeClient | null>(null);
  const [nativeCommands, setNativeCommands] = useState<TripCommands | null>(null);

  useEffect(() => {
    if (!inShell || typeof document === "undefined") return;
    return lockShellViewport(document);
  }, [inShell]);

  useEffect(() => {
    if (!inShell) return;

    const client = new BridgeClient({ webBuildId, scope: scope ?? globalThis });
    clientRef.current = client;
    beginShellArchiveBridge();
    const nativeCommands = commandsOver(client);
    setNativeCommands(nativeCommands);

    if (!client.attach()) {
      // A descriptor with no transport is a broken shell, never a browser.
      rejectShellArchiveBridge(new Error("native archive bridge unavailable"));
      setState("native-error");
      return;
    }

    const unsubscribe = client.subscribe((message) => {
      if (message.type === "session.stopped") {
        endTrip(message.payload.sessionId);
        return;
      }
      if (message.type === "snapshot.update") {
        showTrip(message.payload.snapshot, () => void nativeCommands.requestSnapshot());
        setAwaitsTrip(false);
        return;
      }

      if (message.type === "deep-link.open") {
        const intent = readNativeDeepLink(message.payload);
        if (!intent) return;
        applyNativeDeepLink(intent, {
          replaceSearch: (query) => {
            const url = new URL(window.location.href);
            url.search = query;
            window.history.replaceState(window.history.state, "", url.toString());
          },
          notify: () => window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT)),
          // The navigation view mounts itself off store state, so bringing the
          // trip to the front is exactly reconciling with native.
          showActiveNavigation: () => void nativeCommands.requestSnapshot(),
        });
        return;
      }
    });

    let cancelled = false;
    const hello = client.hello();
    setShellFileSave(
      hello.then(
        ({ selectedProtocolVersion, capabilities }) =>
          selectedProtocolVersion !== null && capabilities.fileSave ? client : null,
        () => null,
      ),
    );
    hello
      .then((result) => {
        if (cancelled) return;
        setHandshake(result);
        setState(
          result.selectedProtocolVersion === null ? "native-incompatible" : "native-compatible",
        );
        if (result.selectedProtocolVersion !== null && result.capabilities.nativeArchiveStore) {
          resolveShellArchiveBridge(client);
        } else {
          rejectShellArchiveBridge(new Error("native archive store unavailable"));
        }
        // A session that survived a reload is discovered here, not assumed.
        if (result.activeSession) {
          setAwaitsTrip(true);
          void nativeCommands.requestSnapshot();
        }
      })
      .catch(() => {
        if (!cancelled) {
          rejectShellArchiveBridge(new Error("native archive handshake failed"));
          setState("native-error");
        }
      });

    return () => {
      cancelled = true;
      clearShellArchiveBridge();
      setShellFileSave(Promise.resolve(null));
      unsubscribe();
      client.close();
      clientRef.current = null;
      setNativeCommands(null);
    };
  }, [inShell, webBuildId, scope]);

  // Reconcile whenever the page could have missed something: returning to the
  // foreground, or coming back online. Native state wins in both directions —
  // the page asks what is true and never uploads its own guess as a recovery.
  useEffect(() => {
    if (!nativeCommands || state !== "native-compatible") return;
    const host = (scope ?? globalThis) as {
      addEventListener?: (type: string, handler: () => void) => void;
      removeEventListener?: (type: string, handler: () => void) => void;
      document?: { visibilityState?: string };
    };
    if (typeof host.addEventListener !== "function") return;

    let scheduled = false;
    const reconcile = () => {
      if (host.document && host.document.visibilityState === "hidden") return;
      // Foregrounding and reconnecting usually arrive together; one request is
      // the honest answer to both.
      if (scheduled) return;
      scheduled = true;
      void nativeCommands.requestSnapshot().finally(() => {
        scheduled = false;
      });
    };

    host.addEventListener("visibilitychange", reconcile);
    host.addEventListener("online", reconcile);
    return () => {
      host.removeEventListener?.("visibilitychange", reconcile);
      host.removeEventListener?.("online", reconcile);
    };
  }, [nativeCommands, state, scope]);

  const value = useMemo<MobileRuntime>(
    () => ({
      state,
      isInstalledShell: inShell,
      features: shellFeatureBoundary(scope ?? globalThis),
      handshake,
      awaitsTrip,
      client: clientRef.current,
      commands: inShell ? nativeCommands : pageCommands,
      pageTrip: inShell ? null : pageTrip,
    }),
    [state, inShell, handshake, awaitsTrip, scope, nativeCommands],
  );

  return <MobileRuntimeContext.Provider value={value}>{children}</MobileRuntimeContext.Provider>;
}

export function useMobileRuntimeContext(): MobileRuntime {
  return useContext(MobileRuntimeContext);
}

export { BROWSER_RUNTIME };
