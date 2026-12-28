import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  Alert,
  Linking,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { WebView } from "react-native-webview";
import { offlineHtml } from "../assets/offline.generated";
import { buildChannelBootstrapScript } from "./bridge/outboundScript";
import { carInstanceChanged } from "./car/carRuntime";
import { getRuntimeConfig, type MobileRuntimeConfig } from "./config/runtimeConfig";
import { useConnectivity } from "./connectivity/useConnectivity";
import { checkTripCleanup } from "./instances/checkTripCleanup";
import {
  deleteInstanceArchives,
  instanceConfig,
  removeInstance,
  selectedConfig,
  selectInstance,
} from "./instances/instances";
import { ServerPicker } from "./instances/ServerPicker";
import { clearWebsiteData } from "./instances/websiteData";
import { mobileLog } from "./lib/mobileLog";
import { useAppVisibility } from "./lifecycle/useAppLifecycle";
import { buildWebVisibilityScript } from "./lifecycle/webVisibility";
import type { DeepLinkIntent } from "./links/deepLinkIntent";
import { useIncomingLinks } from "./links/useIncomingLinks";
import { surfaceCopy } from "./navigation/surfaces/surfaceModel";
import { getTripCore, navigationExecutor } from "./navigation/tripCore";
import { PermissionPrompts } from "./permissions/PermissionPrompts";
import { FeasibilityOverlay } from "./shell/FeasibilityOverlay";
import { LoadingOverlay } from "./shell/LoadingOverlay";
import { NativeRecoveryOverlay } from "./shell/NativeRecoveryOverlay";
import { type NativePalette, useNativePalette } from "./shell/nativeTheme";
import { classifyNavigation } from "./shell/originPolicy";
import type { ShellAction } from "./shell/ShellState";
import { deviceMobileLocale, shellCopy } from "./shell/shellCopy";
import { INITIAL_SHELL, shellReducer } from "./shell/shellReducer";
import { useHardwareBack } from "./shell/useHardwareBack";
import { useShellRuntime } from "./shell/useShellRuntime";
import { getDatabase } from "./storage/database";
import { HAS_TRIP } from "./storage/sql";

const MAX_RENDERER_RESTARTS = 2;
/** How long a stored copy of the web app may take to connect. The page itself allows 15 seconds. */
const STORED_COPY_CONNECT_TIMEOUT_MS = 20_000;

const styles = StyleSheet.create({
  root: { flex: 1 },
  webView: { flex: 1 },
});

/**
 * The app draws edge to edge, so the status bar sits over whatever is behind
 * it: a native screen in the system appearance, or the page, which follows the
 * same appearance by default. Its icons have to contrast with that.
 */
function ShellStatusBar({ palette }: { palette: NativePalette }): ReactElement {
  return <StatusBar barStyle={palette.scheme === "dark" ? "light-content" : "dark-content"} />;
}

function ProductShell({
  config,
  onSelected,
}: {
  config: MobileRuntimeConfig;
  onSelected(config: MobileRuntimeConfig): void;
}): ReactElement {
  const switching = useRef(false);
  async function checkInbox() {
    // Fail closed on a listing error, even if the inbox is temporarily unavailable.
    const items = await intakePort.list().catch(() => null);
    if (!items) return "intakeUnavailable" as const;
    return items.length ? ("pendingIntake" as const) : null;
  }

  // Wait for React to detach the document before erasing its storage.
  const [detached, setDetached] = useState<() => void>();
  useEffect(() => {
    detached?.();
  }, [detached]);
  /**
   * Ends a trip that was only prepared. Nothing is guided yet, so another server
   * is the later wish, and a start of that trip is refused from now on.
   */
  async function dropPreparation() {
    const { repository } = await getTripCore(config.webOrigin);
    const session = await repository.loadActive(Date.now());
    if (session?.status !== "preparing") return;
    await (await navigation)?.coordinator.closeFinishedSession(session.sessionId);
  }

  /** Its question is below the list of servers, where nobody can answer it. */
  const startIsAsking = async () => Boolean((await navigation)?.isAskingToStart());

  async function clear(origin: string | null) {
    if (switching.current) throw new Error("Selection in progress");
    const replace = origin === config.webOrigin;
    const defaults = getRuntimeConfig();
    // Removing an idle server must not drop commands from the running trip.
    switching.current = replace || origin === null;
    let committed = false;
    try {
      if (await startIsAsking()) return "removeTrip" as const;
      if (replace) await dropPreparation();
      return await navigationExecutor.run(async () => {
        const db = await getDatabase();
        if (replace) {
          if (await db.getFirstAsync(HAS_TRIP)) return "removeTrip" as const;
          if (!(await checkTripCleanup(true).catch(() => false))) return "cleanupFailed" as const;
          const blocked = await checkInbox();
          if (blocked) return blocked;
        }
        if (replace || origin === null) {
          voice.cancel();
          shell.registry.invalidate();
          shell.bridge.discardQueue();
          await new Promise<void>((resolve) => setDetached(() => resolve));
        }
        if (origin === null) {
          await clearWebsiteData(null);
        } else {
          const result = await removeInstance(
            db,
            origin,
            config.webOrigin,
            defaults.webOrigin,
            async () => {
              await clearWebsiteData(origin);
              // A share may have arrived while WebKit was clearing records.
              if (replace && (await checkInbox())) throw new Error("Inbox changed");
              await deleteInstanceArchives(origin, archivePort);
            },
          );
          if (result !== "removed") return result;
          if (replace) {
            committed = true;
            carInstanceChanged(defaults.webOrigin);
            onSelected(defaults);
          }
        }
        return "cleared" as const;
      });
    } catch {
      return "clearFailed" as const;
    } finally {
      if (!committed) {
        switching.current = false;
        setDetached(undefined);
      }
    }
  }

  async function select(origin: string, confirmedTrip?: string) {
    if (switching.current) throw new Error("Selection in progress");
    const next = instanceConfig(getRuntimeConfig(), origin);
    switching.current = true;
    let committed = false;
    try {
      if (await startIsAsking()) return "activeTrip" as const;
      await dropPreparation();
      const { executor, repository } = await getTripCore(config.webOrigin);
      const session = await repository.loadActive(Date.now());
      if (session) {
        const blocked = await checkInbox();
        if (blocked) return blocked;
        const composed = await navigation;
        // One prepared since then is about to start.
        if (!composed || session.status === "preparing") return "activeTrip" as const;
        if (!confirmedTrip) return { sessionId: session.sessionId };
        // Stop through the normal terminal path, outside its own executor.
        if (
          session.sessionId !== confirmedTrip ||
          !(await composed.coordinator.stopNatively(confirmedTrip))
        )
          return "activeTrip" as const;
      }
      // A new phone/car start or incoming share can arrive during confirmation.
      // Recheck before committing. Never stop a successor on the old consent.
      return await executor.run(async () => {
        const db = await getDatabase();
        if (await db.getFirstAsync(HAS_TRIP)) return "activeTrip" as const;
        if (!(await checkTripCleanup(!session).catch(() => false))) return "cleanupFailed" as const;
        const blocked = await checkInbox();
        if (blocked) return blocked;
        const result = await selectInstance(db, origin, Date.now());
        if (result === "selected") {
          committed = true;
          shell.registry.invalidate();
          carInstanceChanged(origin);
          onSelected(next);
        }
        return result;
      });
    } finally {
      if (!committed) switching.current = false;
    }
  }
  const locale = useMemo(() => deviceMobileLocale(), []);
  const palette = useNativePalette();
  const [shellState, dispatchShell] = useReducer(shellReducer, INITIAL_SHELL);
  // Remounting the WebView is the only reliable way to retry a load that failed
  // before any document existed; `reload()` on a blank view is a no-op.
  const [loadAttempt, setLoadAttempt] = useState(0);
  const currentAttempt = useRef(0);
  const [rendererLosses, setRendererLosses] = useState(0);
  const [bundled, setBundled] = useState(false);
  const [offlineReady, setOfflineReady] = useState(false);
  const visibility = useAppVisibility();
  const visibilityRef = useRef(visibility);
  visibilityRef.current = visibility;
  const connectivity = useConnectivity();
  const [serversOpen, setServersOpen] = useState(false);
  const serversOpenRef = useRef(serversOpen);
  serversOpenRef.current = serversOpen;

  const webViewRef = useRef<WebView>(null);
  const webSource = useMemo(
    () =>
      bundled
        ? { html: offlineHtml, baseUrl: "about:blank" }
        : { uri: new URL(config.webOrigin).href },
    [bundled, config.webOrigin],
  );
  const handleNavigationStateChange = useHardwareBack(webViewRef);
  useEffect(() => {
    webViewRef.current?.injectJavaScript(buildWebVisibilityScript(visibility));
  }, [visibility]);
  // Shell states follow the composition, which reports each guidance change
  // once and every end once, whoever caused it. A recomposed runtime reloads
  // the page so that it handshakes with the fresh bridge.
  const { shell, navigation, voice, voiceIntent, prompter, intakePort, archivePort, files } =
    useShellRuntime(
      {
        config,
        locale,
        inject: (script) => webViewRef.current?.injectJavaScript(script),
        isAppActive: () => visibilityRef.current === "active",
        isPageCovered: () => serversOpenRef.current,
        onNavigatingChanged: (navigating) =>
          dispatchShell({ type: navigating ? "session-started" : "session-ended" }),
        onSessionEnded: () => dispatchShell({ type: "session-ended" }),
      },
      () => setLoadAttempt(++currentAttempt.current),
    );
  useEffect(() => {
    if (visibility !== "active") voice.suspend();
  }, [visibility, voice]);
  const deliverLink = useCallback(
    (intent: DeepLinkIntent) => {
      shell.bridge.send("deep-link.open", intent);
    },
    [shell],
  );
  const requestNativeEnd = useCallback(
    (sessionId: string) => {
      void navigation
        .then(async (composed) => {
          const copy = surfaceCopy[locale];
          if (!composed) {
            Alert.alert(copy.unavailable);
            return;
          }
          if ((await composed.activeSession())?.sessionId !== sessionId) {
            Alert.alert(copy.ended);
            return;
          }
          Alert.alert(copy.end, copy.confirm, [
            { text: copy.cancel, style: "cancel" },
            {
              text: copy.end,
              style: "destructive",
              onPress: () => {
                void composed.coordinator
                  .stopNatively(sessionId)
                  .catch(() => Alert.alert(copy.endFailed));
              },
            },
          ]);
        })
        .catch(() => Alert.alert(surfaceCopy[locale].unavailable));
    },
    [navigation, locale],
  );
  const incomingLinks = useIncomingLinks(config, deliverLink, requestNativeEnd);

  /**
   * The nonce the document-start script currently publishes.
   *
   * It is rotated after a load finishes or fails, never while one is in flight: the
   * script that carries it runs as the document is created, so changing it
   * mid-navigation would hand the page a value the shell no longer accepts.
   */
  const [publishedNonce, setPublishedNonce] = useState(() => shell.registry.mintNonce());
  const documentInFlight = useRef(true);
  const missingDocumentTagReported = useRef(false);

  // Retire the old view synchronously. An error is often followed by a finish,
  // and a renderer can die before the next bootstrap nonce was prepared.
  const replaceDocument = useCallback(
    (local: boolean, losses = 0) => {
      if (loadAttempt !== currentAttempt.current) return;
      documentInFlight.current = false;
      voice.cancel();
      files.discard();
      incomingLinks.documentStarted();
      shell.registry.invalidate();
      shell.bridge.discardQueue();
      setPublishedNonce(shell.registry.mintNonce());
      setOfflineReady(false);
      setBundled(local);
      setRendererLosses(losses);
      setLoadAttempt(++currentAttempt.current);
      dispatchShell(
        local || losses > MAX_RENDERER_RESTARTS
          ? { type: "document-load-failed", offline: connectivity.displayed === "offline" }
          : { type: "document-load-started" },
      );
    },
    [loadAttempt, shell, connectivity.displayed, incomingLinks, voice, files],
  );

  const handleLoadFailure = useCallback(() => {
    if (loadAttempt !== currentAttempt.current) return;
    if (!bundled) {
      replaceDocument(true);
      return;
    }
    // Never loop on a broken local page. Keep native recovery and End.
    documentInFlight.current = false;
    shell.registry.invalidate();
    shell.bridge.discardQueue();
    setOfflineReady(false);
  }, [bundled, loadAttempt, replaceDocument, shell]);

  // A stored copy can lack scripts or not fit this version of the app, and then
  // never connects. The app has its built-in map, which "/offline" opens, and the
  // server a page that fits, once the network is back. Only the document knows
  // that it is a copy: the phone can have a network that does not reach the
  // server, and a sign-in page of the server does not connect either.
  const { page, hostedReady, online, wasOffline } = shellState.context;
  const waitsForBridge = page === "loaded" && !hostedReady;
  const networkReturned = online && wasOffline;
  useEffect(() => {
    if (!waitsForBridge) return;
    const leave = networkReturned ? "location.reload()" : 'location.replace("/offline")';
    const timer = setTimeout(
      () =>
        webViewRef.current?.injectJavaScript(
          `if(document.documentElement.hasAttribute("data-openmapx-stored-copy")) ${leave};true;`,
        ),
      STORED_COPY_CONNECT_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [waitsForBridge, networkReturned]);

  // Only an explicit retry or a change of mode starts a new recovery budget.
  // A crash can happen even after a successful load and handshake.
  const rendererLost = useCallback(
    () => replaceDocument(bundled, rendererLosses + 1),
    [replaceDocument, bundled, rendererLosses],
  );

  const isOfflinePage = useCallback(
    (url?: string) =>
      !!url &&
      classifyNavigation(url, config) === "allow-in-webview" &&
      /^\/offline\/?$/.test(new URL(url).pathname),
    [config],
  );

  const handleLoadStart = useCallback(
    (event?: { nativeEvent?: { url?: string; openmapxDocumentStart?: boolean } }) => {
      if (loadAttempt !== currentAttempt.current) return;
      // Android history callbacks can report loading=true even after a finish.
      // Only the patched native onPageStarted event identifies a new document.
      // A stale development APK must fail closed, never guess from progress.
      if (Platform.OS === "android" && event?.nativeEvent?.openmapxDocumentStart !== true) {
        if (
          __DEV__ &&
          event?.nativeEvent?.openmapxDocumentStart === undefined &&
          !missingDocumentTagReported.current
        ) {
          missingDocumentTagReported.current = true;
          mobileLog.error(
            "OpenMapX document-start tag missing; rebuild the Android development app.",
          );
        }
        return;
      }
      const url = event?.nativeEvent?.url;
      if (bundled && url !== "about:blank") {
        webViewRef.current?.stopLoading();
        handleLoadFailure();
        return;
      }
      if (!bundled && isOfflinePage(url)) {
        handleLoadFailure();
        return;
      }
      documentInFlight.current = true;
      // A real top-level navigation or reload.
      //
      // Navigation and its location driver survive a reload. Voice input and a
      // file being handed over belong to this document and end with it.
      voice.cancel();
      files.discard();
      incomingLinks.documentStarted();
      shell.registry.adoptDocument(publishedNonce, Date.now(), bundled);
      shell.bridge.discardQueue();
      if (bundled) setOfflineReady(false);
      else dispatchShell({ type: "document-load-started" });
    },
    [
      publishedNonce,
      shell,
      incomingLinks,
      voice,
      files,
      bundled,
      loadAttempt,
      handleLoadFailure,
      isOfflinePage,
    ],
  );

  const handleLoadEnd = useCallback(
    (event?: { nativeEvent?: { url?: string } }) => {
      if (loadAttempt !== currentAttempt.current) return;
      if (!bundled && isOfflinePage(event?.nativeEvent?.url)) {
        handleLoadFailure();
        return;
      }
      // iOS emits load-end for pushState/replaceState too. Only the first end
      // after an actual start prepares the next document's bootstrap nonce.
      if (!documentInFlight.current) return;
      documentInFlight.current = false;
      // A load can finish while backgrounded; lifecycle delivery to the previous
      // document must not leave this document thinking the app is visible.
      webViewRef.current?.injectJavaScript(buildWebVisibilityScript(visibilityRef.current));
      if (!bundled) {
        // A cached service-worker fallback retains the requested document URL.
        // Route the static marker through the same navigation policy, even when
        // the offline document's own JS chunks are unavailable.
        webViewRef.current?.injectJavaScript(
          'if(document.querySelector("main[data-openmapx-offline]") && location.pathname!=="/offline") location.replace("/offline");true;',
        );
        dispatchShell({ type: "document-load-succeeded" });
      }
      // Prepare a different nonce for whatever document loads next.
      setPublishedNonce(shell.registry.mintNonce());
    },
    [shell, bundled, loadAttempt, isOfflinePage, handleLoadFailure],
  );

  const announceIntake = useCallback(async () => {
    try {
      if (!(await intakePort.available())) return;
      const items = await intakePort.list();
      if (shell.registry.handshake()) {
        shell.bridge.send("intake.changed", { pendingCount: items.length });
      }
    } catch {
      /* Optional module absence cannot interrupt navigation. */
    }
  }, [intakePort, shell]);
  useEffect(
    () =>
      intakePort.listen(() => {
        void announceIntake();
      }),
    [intakePort, announceIntake],
  );
  useEffect(() => {
    if (visibility === "active") void announceIntake();
  }, [visibility, announceIntake]);
  const handleMessage = useCallback(
    (event: { nativeEvent: { url?: string; data?: string } }) => {
      if (switching.current || loadAttempt !== currentAttempt.current) return;
      // Rejections are silent by design: an error reply to an unauthenticated
      // sender is itself an oracle, and every rejection path is side-effect free.
      void shell.bridge
        .receive(event.nativeEvent)
        .then((outcome) => {
          if (
            loadAttempt === currentAttempt.current &&
            outcome.status === "handled" &&
            outcome.type === "web.hello" &&
            shell.registry.handshake()
          ) {
            files.discard();
            if (bundled) {
              setOfflineReady(true);
              return;
            }
            dispatchShell({ type: "hosted-bridge-ready" });
            incomingLinks.bridgeReady();
            void announceIntake();
          }
        })
        .catch(() => undefined);
    },
    [shell, incomingLinks, announceIntake, bundled, loadAttempt, files],
  );

  const openExternally = useCallback((url: string) => {
    // `openURL` rejects for schemes no installed app handles. Swallowing that is
    // correct: the user tapped a link we deliberately refuse to render, and a
    // native crash would be a far worse outcome than nothing happening.
    void Linking.openURL(url).catch(() => undefined);
  }, []);

  const handleNavigationRequest = useCallback(
    (request: { url: string; isTopFrame: boolean }): boolean => {
      if (loadAttempt !== currentAttempt.current) return false;
      if (bundled) {
        // Only the bundled style's fixed credit links can leave via the OS.
        if (
          [
            "https://www.openstreetmap.org/copyright",
            "https://openmaptiles.org/",
            "https://openfreemap.org/",
          ].includes(request.url)
        )
          openExternally(request.url);
        return request.url === "about:blank";
      }
      if (request.isTopFrame && isOfflinePage(request.url)) {
        handleLoadFailure();
        return false;
      }
      const decision = classifyNavigation(request.url, config);
      if (decision === "allow-in-webview") return true;
      if (decision === "open-system") openExternally(request.url);
      return false;
    },
    [config, openExternally, bundled, handleLoadFailure, isOfflinePage, loadAttempt],
  );

  // Connectivity is an input to the shell's explanation, never authority over a
  // session: losing the network does not end navigation or discard a route.
  useEffect(() => {
    dispatchShell({ type: "connectivity-changed", online: connectivity.displayed !== "offline" });
  }, [connectivity.displayed]);

  // Durable session state and the operating-system driver are the authority.
  // Reconcile on process creation and every visibility transition; never infer
  // navigation from what the WebView happened to render.
  useEffect(() => {
    let disposed = false;
    void navigation
      .then((composed) => composed?.recovery.reconcile(visibility))
      .then((event) => {
        if (event && !disposed) dispatchShell({ type: event });
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [navigation, visibility]);

  /**
   * Keep-awake, coasting and offered routes, narrowly.
   *
   * The navigation composition holds the screen only while the app is
   * foregrounded, a session is being tracked and its keep-screen-on setting is
   * on, and moves the puck through a gap in location delivery only while the
   * app is foregrounded. The list of servers covers the page, which counts as
   * not seeing the trip. It re-checks after its own commits; visibility changes,
   * that list and recovery outcomes (which change `navigating`) happen here, so
   * they ask it to look again. Neither is part of the background task: holding a wake
   * lock or running a timer from a headless callback would drain the battery
   * for a screen nobody is looking at.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: visibility, the list of servers and navigating are the triggers for a fresh review, not values the effect reads.
  useEffect(() => {
    void navigation.then((composed) => composed?.reviewForegroundWork()).catch(() => undefined);
  }, [navigation, visibility, serversOpen, shellState.context.navigating]);

  const handleShellAction = useCallback(
    (action: ShellAction) => {
      switch (action) {
        case "retry":
          replaceDocument(false);
          return;
        case "open-network-settings":
        case "open-app-settings":
          void Linking.openSettings().catch(() => undefined);
          return;
        case "resume":
          void navigation
            .then((composed) => composed?.recovery.resume())
            .then((event) => {
              if (event) dispatchShell({ type: event });
            })
            .catch(() => undefined);
          return;
        case "end":
          void navigation
            .then((composed) => composed?.recovery.end())
            .then((event) => {
              if (event) dispatchShell({ type: event });
            })
            .catch(() => Alert.alert(surfaceCopy[locale].endFailed));
          return;
        case "dismiss":
          dispatchShell({ type: "dismissed" });
      }
    },
    [navigation, replaceDocument, locale],
  );

  return (
    <View style={[styles.root, { backgroundColor: palette.background }]}>
      <ShellStatusBar palette={palette} />
      {!config.feasibilityMode && (
        <ServerPicker
          config={config}
          locale={locale}
          open={serversOpen}
          setOpen={setServersOpen}
          select={select}
          clear={clear}
        />
      )}
      {/* Touching the server picker must not authorize web voice input. */}
      <View
        style={[styles.root, bundled && { flexDirection: "column-reverse" }]}
        onTouchStart={voiceIntent.touched}
        testID="product-shell"
      >
        {!detached && rendererLosses <= MAX_RENDERER_RESTARTS && (
          <WebView<object>
            key={loadAttempt}
            ref={webViewRef}
            source={webSource}
            style={styles.webView}
            // Our Android WebView patch skips only the top inset handled by ServerPicker.
            automaticallyAdjustContentInsets={
              Platform.OS === "android" && !config.feasibilityMode ? false : undefined
            }
            // A wrapper whitelist miss launches Linking before our policy runs.
            // Route every request to handleNavigationRequest, including custom schemes.
            originWhitelist={["*"]}
            mixedContentMode="never"
            allowFileAccess={false}
            allowFileAccessFromFileURLs={false}
            allowUniversalAccessFromFileURLs={false}
            allowsInlineMediaPlayback={false}
            // Native voice input owns the microphone; WebView capture remains denied.
            mediaCapturePermissionGrantType="deny"
            // Android only: a page that could ask the WebView for geolocation would
            // be a second location producer racing native's, which keeps working
            // with the screen off. iOS has no such switch; there WebKit asks the
            // user when page code calls navigator.geolocation.
            geolocationEnabled={false}
            setSupportMultipleWindows={false}
            javaScriptCanOpenWindowsAutomatically={false}
            sharedCookiesEnabled
            thirdPartyCookiesEnabled={false}
            allowsBackForwardNavigationGestures={!bundled}
            onShouldStartLoadWithRequest={handleNavigationRequest}
            // Android's Back button goes back in the page before it leaves the app.
            onNavigationStateChange={handleNavigationStateChange}
            onOpenWindow={(event) => {
              // Popups get the same structural policy as ordinary navigation; they
              // never open a second in-app browser.
              handleNavigationRequest({ url: event.nativeEvent.targetUrl, isTopFrame: false });
            }}
            // The nonce goes in before any page script runs, and only into the main
            // frame — an iframe never receives it, so it cannot address the channel.
            injectedJavaScriptBeforeContentLoaded={buildChannelBootstrapScript(publishedNonce)}
            injectedJavaScriptBeforeContentLoadedForMainFrameOnly
            injectedJavaScriptForMainFrameOnly
            // Only the map zooms; the interface never scales under a pinch or double
            // tap. WKWebView has no such switch, so the page narrows its own viewport
            // when it finds the shell descriptor.
            setBuiltInZoomControls={false}
            setDisplayZoomControls={false}
            onMessage={handleMessage}
            onLoadStart={handleLoadStart}
            onLoadEnd={handleLoadEnd}
            onContentProcessDidTerminate={rendererLost}
            onRenderProcessGone={rendererLost}
            onError={handleLoadFailure}
            onHttpError={handleLoadFailure}
            // Remote inspection only in development builds; a release WebView stays
            // closed to debuggers.
            webviewDebuggingEnabled={__DEV__}
            testID="product-webview"
          />
        )}
        {shellState.state.kind === "loading" ? <LoadingOverlay locale={locale} /> : null}
        <NativeRecoveryOverlay
          key={`recovery-${loadAttempt}`}
          locale={locale}
          compact={offlineReady || shellState.context.page === "loaded"}
          state={shellState.state}
          onAction={handleShellAction}
        />
      </View>
      <PermissionPrompts prompter={prompter} locale={locale} />
      {config.feasibilityMode ? <FeasibilityOverlay /> : null}
    </View>
  );
}

export function App(): ReactElement {
  // A malformed compiled configuration is fatal by design: continuing would
  // mean guessing which server to trust.
  const configuration = useMemo(() => {
    try {
      getRuntimeConfig();
      return true;
    } catch {
      return false;
    }
  }, []);
  const locale = useMemo(() => deviceMobileLocale(), []);
  const palette = useNativePalette();

  if (!configuration) {
    return (
      <View style={[styles.root, { backgroundColor: palette.background }]}>
        <ShellStatusBar palette={palette} />
        <NativeRecoveryOverlay
          locale={locale}
          state={{ kind: "fatal-config" }}
          onAction={() => undefined}
        />
      </View>
    );
  }
  return <SelectedShell />;
}

function SelectedShell(): ReactElement {
  const [selected, setSelected] = useState<MobileRuntimeConfig>();
  const [failed, setFailed] = useState(false);
  const locale = deviceMobileLocale();
  const palette = useNativePalette();
  useEffect(() => {
    if (failed) return;
    let disposed = false;
    void selectedConfig()
      .then((config) => {
        if (!disposed) setSelected(config);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, [failed]);
  if (failed)
    return (
      <View
        style={{
          flex: 1,
          padding: 24,
          justifyContent: "center",
          backgroundColor: palette.background,
        }}
      >
        <Text accessibilityRole="alert" style={{ color: palette.title }}>
          {shellCopy(locale, "serverStorageError")}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => setFailed(false)}
          style={{ paddingVertical: 16 }}
        >
          <Text style={{ color: palette.accent }}>{shellCopy(locale, "retry")}</Text>
        </Pressable>
      </View>
    );
  if (!selected) return <LoadingOverlay locale={locale} />;
  return <ProductShell key={selected.webOrigin} config={selected} onSelected={setSelected} />;
}
