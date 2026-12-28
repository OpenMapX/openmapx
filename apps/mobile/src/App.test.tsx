jest.mock("expo-speech-recognition", () => ({
  ExpoSpeechRecognitionModule: { supportsOnDeviceRecognition: jest.fn(() => false) },
}));

import { MOBILE_PROTOCOL_MAX, MOBILE_PROTOCOL_MIN } from "@openmapx/core/navigation";
import { notificationIdFor } from "@openmapx/navigation-session";
import { groundSessionFixture, transitSessionFixture } from "@openmapx/navigation-session/testing";
import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";
import { act, fireEvent, render } from "@testing-library/react-native";
import { StrictMode } from "react";
import {
  AccessibilityInfo,
  Alert,
  AppState,
  BackHandler,
  Linking,
  Platform,
  Share,
  StatusBar,
  StyleSheet,
} from "react-native";
import { createOnShouldStartLoadWithRequest } from "react-native-webview/lib/WebViewShared";
import { App } from "./App";
import { type SystemAuthResult, SystemAuthSession } from "./auth/SystemAuthSession";
import { resetRuntimeConfigCache } from "./config/runtimeConfig";
import { FileSaveController } from "./files/FileSaveController";
import * as instancesModule from "./instances/instances";
import * as websiteData from "./instances/websiteData";
import { IntakeController } from "./intake/IntakeController";
import * as intakeModule from "./intake/nativeIntakeModule";
import { resetLaunchClaimForTests } from "./links/useIncomingLinks";
import { createLocationDriver } from "./location/createLocationDriver";
import { ForegroundLocationService } from "./location/ForegroundLocationService";
import { getTripCore, navigationExecutor, resetTripCore } from "./navigation/tripCore";
import { ExpoNotificationScheduler } from "./notifications/ExpoNotificationScheduler";
import * as storage from "./storage/database";
import { migrateSessionSchema } from "./storage/migrations";
import { SessionRepository } from "./storage/SessionRepository";
import { CURRENT_INSTANCE, SELECT_INSTANCE } from "./storage/sql";
import { openTestDatabase } from "./storage/testing/nodeSqliteDatabase";
import { VoiceInputController } from "./voice/VoiceInputController";

/** Props of the most recently rendered WebView, captured by the mock below. */
let mockWebViewProps: Record<string, unknown> = {};
let mockInjectedScripts: string[] = [];
const mockRecoveryController = {
  reconcile: jest.fn(),
  resume: jest.fn(),
  end: jest.fn(),
};

jest.mock("../assets/offline.generated", () => ({ offlineHtml: "<main></main>" }), {
  virtual: true,
});

jest.mock("react-native-webview", () => {
  const React = require("react") as typeof import("react");
  const { View } = require("react-native") as typeof import("react-native");
  return {
    WebView: React.forwardRef((props: Record<string, unknown>, ref) => {
      mockWebViewProps = props;
      React.useImperativeHandle(ref, () => ({
        injectJavaScript: (script: string) => mockInjectedScripts.push(script),
        goBack: () => mockInjectedScripts.push("<goBack>"),
      }));
      return React.createElement(View, { testID: props.testID as string });
    }),
  };
});

// The probe surface owns SQLite and the location driver; the shell test only
// needs to know whether it is mounted.
jest.mock("./shell/FeasibilityOverlay", () => {
  const React = require("react") as typeof import("react");
  const { View } = require("react-native") as typeof import("react-native");
  return { FeasibilityOverlay: () => React.createElement(View, { testID: "feasibility-overlay" }) };
});

/** A composed foreground navigation graph, standing in for the native one. */
const mockNavigation = {
  coordinator: { dispatch: jest.fn(), stopNatively: jest.fn() },
  // The composition routes navigation commands to its coordinator.
  dispatch: (message: unknown) => mockNavigation.coordinator.dispatch(message),
  capabilities: jest.fn(),
  activeSession: jest.fn(),
  isAskingToStart: jest.fn(() => false),
  reviewForegroundWork: jest.fn(async () => undefined),
  recovery: mockRecoveryController,
  reportInvalidSend: jest.fn(),
  dispose: jest.fn(),
};
const mockCreateForegroundNavigation = jest.fn();
jest.mock("./navigation/createForegroundNavigation", () => ({
  createForegroundNavigation: (...args: unknown[]) => mockCreateForegroundNavigation(...args),
}));

const NAVIGATION_CAPABILITIES = {
  groundNavigation: true,
  transitNavigation: true,
  backgroundLocation: true,
  localNotifications: true,
  speech: true,
};

const RELEASE_MANIFEST = {
  release: true,
  feasibilityMode: false,
  webOrigin: "https://openmapx.com",
  apiOrigin: "https://openmapx.com",
  webHost: "openmapx.com",
  appId: "org.openmapx.app",
  scheme: "openmapx",
};

let mockManifest: unknown = RELEASE_MANIFEST;

jest.mock("expo-constants", () => ({
  __esModule: true,
  get default() {
    return { expoConfig: { extra: { mobile: mockManifest } } };
  },
}));

// The `expo-constants` mock reads `mockManifest` through a getter, so a test
// only has to reassign it and clear the memoised config before rendering.
// `render` is asynchronous in React Native Testing Library 14.
async function renderApp() {
  resetRuntimeConfigCache();
  return render(<App />);
}

let appDb: storage.Database;
afterEach(async () => {
  await appDb.closeAsync();
});
beforeEach(async () => {
  resetLaunchClaimForTests();
  resetTripCore();
  appDb = openTestDatabase();
  await migrateSessionSchema(appDb);
  jest.spyOn(storage, "getDatabase").mockResolvedValue(appDb);
  jest.spyOn(createLocationDriver(), "isRunning").mockResolvedValue(false);
  jest.spyOn(ExpoNotificationScheduler.prototype, "pending").mockResolvedValue([]);
  mockManifest = RELEASE_MANIFEST;
  mockWebViewProps = {};
  mockInjectedScripts = [];
  jest.spyOn(Linking, "openURL").mockResolvedValue(undefined);
  jest.spyOn(Linking, "getInitialURL").mockResolvedValue(null);
  mockRecoveryController.reconcile.mockResolvedValue("session-ended");
  mockRecoveryController.resume.mockResolvedValue("session-started");
  mockRecoveryController.end.mockResolvedValue("session-ended");
  // Jest has no native location, storage or audio modules, so by default the
  // graph fails to compose, as it would on a device missing one of them.
  mockCreateForegroundNavigation.mockReset();
  mockCreateForegroundNavigation.mockRejectedValue(new Error("no native modules"));
  mockNavigation.coordinator.stopNatively.mockReset();
  mockNavigation.coordinator.stopNatively.mockResolvedValue(true);
  mockNavigation.coordinator.dispatch.mockReset();
  mockNavigation.coordinator.dispatch.mockResolvedValue(undefined);
  mockNavigation.capabilities.mockReturnValue(NAVIGATION_CAPABILITIES);
  mockNavigation.activeSession.mockResolvedValue(null);
  mockNavigation.dispose.mockReset();
});

describe("App WebView policy", () => {
  it("renders exactly one WebView pointed at the compiled origin", async () => {
    const view = await renderApp();
    expect(view.getByTestId("product-webview")).toBeTruthy();
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
  });

  it("lets the Android server bar handle the top inset for hosted and bundled pages", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    await renderApp();
    expect(mockWebViewProps.automaticallyAdjustContentInsets).toBe(false);
    await act(async () => (mockWebViewProps.onError as () => void)());
    expect(mockWebViewProps.source).toMatchObject({ baseUrl: "about:blank" });
    expect(mockWebViewProps.automaticallyAdjustContentInsets).toBe(false);
  });

  it.each([
    ["android", true],
    ["ios", false],
    ["ios", true],
  ] as const)(
    "keeps default insets on %s with feasibilityMode=%s",
    async (platform, feasibilityMode) => {
      jest.replaceProperty(Platform, "OS", platform);
      mockManifest = { ...RELEASE_MANIFEST, release: false, feasibilityMode };
      await renderApp();
      expect(mockWebViewProps.automaticallyAdjustContentInsets).toBeUndefined();
    },
  );

  it("forwards app visibility and reapplies it when a document finishes loading", async () => {
    let change: ((status: "active" | "background" | "inactive") => void) | undefined;
    jest.spyOn(AppState, "addEventListener").mockImplementation((type, handler) => {
      if (type === "change") change = handler;
      return { remove: jest.fn() };
    });
    await renderApp();
    mockInjectedScripts = [];
    await act(async () => change?.("background"));
    const hiddenScript = mockInjectedScripts.at(-1);
    expect(hiddenScript).toContain('"hidden"');
    mockInjectedScripts = [];
    await act(async () => (mockWebViewProps.onLoadEnd as () => void)());
    expect(mockInjectedScripts).toContain(hiddenScript);
    await act(async () => change?.("active"));
    expect(mockInjectedScripts.at(-1)).toContain('"visible"');
  });

  it("sends Android's Back button into the page's history while it has any", async () => {
    let press: (() => boolean | null | undefined) | undefined;
    jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, handler) => {
      press = () => handler({} as never);
      return { remove: jest.fn() };
    });
    await renderApp();
    expect(press?.()).toBe(false);
    await act(async () => {
      (mockWebViewProps.onNavigationStateChange as (state: { canGoBack: boolean }) => void)({
        canGoBack: true,
      });
    });
    expect(press?.()).toBe(true);
    expect(mockInjectedScripts).toContain("<goBack>");
  });

  it("enables the hardening flags the security model depends on", async () => {
    await renderApp();
    expect(mockWebViewProps.limitsNavigationsToAppBoundDomains).toBeUndefined();
    expect(mockWebViewProps.mixedContentMode).toBe("never");
    expect(mockWebViewProps.allowFileAccess).toBe(false);
    expect(mockWebViewProps.allowFileAccessFromFileURLs).toBe(false);
    expect(mockWebViewProps.allowUniversalAccessFromFileURLs).toBe(false);
    expect(mockWebViewProps.setSupportMultipleWindows).toBe(false);
    expect(mockWebViewProps.javaScriptCanOpenWindowsAutomatically).toBe(false);
    expect(mockWebViewProps.thirdPartyCookiesEnabled).toBe(false);
    expect(mockWebViewProps.sharedCookiesEnabled).toBe(true);
    expect(mockWebViewProps.originWhitelist).toEqual(["*"]);
    expect(mockWebViewProps.injectedJavaScriptObject).toBeUndefined();
    expect(mockWebViewProps.injectedJavaScript).toBeUndefined();
    expect(mockWebViewProps.mediaCapturePermissionGrantType).toBe("deny");
    expect(mockWebViewProps.geolocationEnabled).toBe(false);
    expect(mockWebViewProps.setBuiltInZoomControls).toBe(false);
    expect(mockWebViewProps.setDisplayZoomControls).toBe(false);
  });
});

describe("App bridge channel", () => {
  const emitAsync = async (handler: unknown, ...args: unknown[]) => {
    await act(async () => {
      await (handler as (...rest: unknown[]) => unknown)(...args);
    });
  };

  const bootstrap = () => String(mockWebViewProps.injectedJavaScriptBeforeContentLoaded);
  const nonceIn = (script: string) => {
    const nonce = script.match(/nonce:"([^"]+)"/)?.[1];
    if (!nonce) throw new Error("bootstrap script publishes no nonce");
    return nonce;
  };

  const decodedMessages = (): Array<{
    type?: string;
    payload?: Record<string, unknown>;
  }> =>
    mockInjectedScripts.flatMap((script) => {
      const encoded = script.match(/atob\("([A-Za-z0-9+/=]*)"\)/)?.[1];
      if (!encoded) return [];
      return [
        JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as {
          type?: string;
          payload?: Record<string, unknown>;
        },
      ];
    });

  /** The `at` parameter of a delivered deep link; the test fails if the link carries no query. */
  const deepLinkAt = (message: { payload?: Record<string, unknown> } | undefined) => {
    const query = message?.payload?.query;
    if (typeof query !== "string") throw new Error("the delivered deep link has no query");
    return new URLSearchParams(query).get("placeLocation");
  };

  const post = async (nonce: string, message: Record<string, unknown>) => {
    await emitAsync(mockWebViewProps.onMessage, {
      nativeEvent: {
        url: (mockWebViewProps.source as { uri?: string }).uri ?? "about:blank",
        data: JSON.stringify({
          protocolVersion: MOBILE_PROTOCOL_MAX,
          messageId: "message-1",
          channelNonce: nonce,
          sentAtMs: Date.now(),
          ...message,
        }),
      },
    });
  };

  it.each(["onContentProcessDidTerminate", "onRenderProcessGone"])(
    "replaces the document on %s and keeps one guidance runtime",
    async (event) => {
      mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
      mockRecoveryController.reconcile.mockResolvedValue("session-started");
      const view = await renderApp();
      const original = view.getByTestId("product-webview");
      const nonce = nonceIn(bootstrap());
      const stale = mockWebViewProps;
      await emitAsync(stale[event]);
      expect(view.getByTestId("product-webview")).not.toBe(original);
      expect(nonceIn(bootstrap())).not.toBe(nonce);
      await emitAsync(stale.onError);
      expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
      expect(mockNavigation.dispose).not.toHaveBeenCalled();
      expect(mockRecoveryController.reconcile).toHaveBeenCalledTimes(1);
      expect(view.getByTestId("shell-action-end")).toBeTruthy();
    },
  );

  it("keeps End available after a successful hosted load until this document negotiates", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    mockRecoveryController.reconcile.mockResolvedValue("session-started");
    const view = await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart);
    await emitAsync(mockWebViewProps.onLoadEnd);
    expect(view.getByTestId("shell-action-end")).toBeTruthy();
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "hosted",
        minProtocolVersion: MOBILE_PROTOCOL_MIN,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    expect(view.queryByTestId("shell-action-end")).toBeNull();
    await emitAsync(mockWebViewProps.onLoadStart);
    await emitAsync(mockWebViewProps.onLoadEnd);
    expect(view.getByTestId("shell-action-end")).toBeTruthy();
  });

  it("ignores subframe and popup requests for the hosted offline page", async () => {
    await renderApp();
    const url = "https://openmapx.com/offline";
    const hosted = mockWebViewProps;
    await emitAsync(hosted.onShouldStartLoadWithRequest, { url, isTopFrame: false });
    await emitAsync(hosted.onOpenWindow, { nativeEvent: { targetUrl: url } });
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
  });

  it.each([false, true])(
    "stops remounting a crashing renderer until retry (bundled=%s)",
    async (local) => {
      mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
      mockRecoveryController.reconcile.mockResolvedValue("session-started");
      const view = await renderApp();
      if (local) await emitAsync(mockWebViewProps.onError);
      for (let i = 0; i < 3; i++) {
        expect(view.getByTestId("product-webview")).toBeTruthy();
        await emitAsync(mockWebViewProps.onLoadStart, {
          nativeEvent: { url: local ? "about:blank" : "https://openmapx.com/" },
        });
        await emitAsync(mockWebViewProps.onLoadEnd);
        await emitAsync(mockWebViewProps.onRenderProcessGone);
      }
      await emitAsync(mockWebViewProps.onError);
      expect(view.queryByTestId("product-webview")).toBeNull();
      expect(view.getByTestId("shell-action-end")).toBeTruthy();
      await fireEvent.press(view.getByTestId("shell-action-retry"));
      expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
      await emitAsync(mockWebViewProps.onRenderProcessGone);
      expect(view.getByTestId("product-webview")).toBeTruthy();
      expect(mockNavigation.dispose).not.toHaveBeenCalled();
      expect(mockRecoveryController.reconcile).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps End native across a cached fallback, local reload, and explicit hosted retry", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    mockRecoveryController.reconcile.mockResolvedValue("session-started");
    const view = await renderApp();
    const hosted = mockWebViewProps;
    await emitAsync(hosted.onLoadStart);
    await emitAsync(hosted.onLoadEnd, { nativeEvent: { url: "https://openmapx.com/" } });
    expect(
      mockInjectedScripts.some((script) => script.includes("main[data-openmapx-offline]")),
    ).toBe(true);
    expect(view.getByTestId("shell-action-end")).toBeTruthy();
    await emitAsync(hosted.onShouldStartLoadWithRequest, {
      url: "https://openmapx.com/offline",
      isTopFrame: true,
    });
    expect(mockWebViewProps.source).toMatchObject({
      baseUrl: "about:blank",
      html: expect.any(String),
    });
    const localNonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onRenderProcessGone);
    expect(nonceIn(bootstrap())).not.toBe(localNonce);
    expect(mockWebViewProps.source).toMatchObject({ baseUrl: "about:blank" });
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { url: "about:blank" } });
    await emitAsync(mockWebViewProps.onLoadEnd);
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "bundled-offline",
        minProtocolVersion: MOBILE_PROTOCOL_MIN,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    expect(view.queryByTestId("shell-state-offline-navigating")).toBeNull();
    expect(view.getByTestId("shell-action-end")).toBeTruthy();
    const local = mockWebViewProps;
    await fireEvent.press(view.getByTestId("shell-action-retry"));
    expect(nonceIn(bootstrap())).not.toBe(nonce);
    await emitAsync(local.onError);
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    expect(mockRecoveryController.reconcile).toHaveBeenCalledTimes(1);
    expect(mockNavigation.dispose).not.toHaveBeenCalled();
  });

  it("delivers an initial geo link only after a successful handshake", async () => {
    let receiveUrl!: (event: { url: string }) => void;
    jest.spyOn(Linking, "addEventListener").mockImplementation((_type, handler) => {
      receiveUrl = handler;
      return { remove: jest.fn() } as unknown as ReturnType<typeof Linking.addEventListener>;
    });
    jest.spyOn(Linking, "getInitialURL").mockResolvedValue("geo:48.137,11.575");
    await renderApp();
    expect(decodedMessages().some((m) => m.type === "deep-link.open")).toBe(false);
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart);
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "test",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    const intent = decodedMessages().find((m) => m.type === "deep-link.open");
    expect(intent?.payload?.kind).toBe("map");
    expect(deepLinkAt(intent)).toBe("48.137,11.575");
    await act(async () => receiveUrl({ url: "geo:52.52,13.405" }));
    const warm = decodedMessages().filter((m) => m.type === "deep-link.open");
    expect(warm).toHaveLength(2);
    expect(deepLinkAt(warm[1])).toBe("52.52,13.405");
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
  });

  it("does not deliver a pending link to an incompatible bridge", async () => {
    jest.spyOn(Linking, "getInitialURL").mockResolvedValue("geo:48,11");
    await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart);
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "future",
        minProtocolVersion: MOBILE_PROTOCOL_MAX + 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX + 1,
      },
    });
    expect(decodedMessages().some((m) => m.type === "deep-link.open")).toBe(false);
  });

  describe("a page that does not connect", () => {
    const hosted = { uri: "https://openmapx.com/" };
    /** What the phone says about its network, which can come late. */
    let setConnected: (isConnected: boolean) => void;
    const wait = (ms: number) => act(async () => jest.advanceTimersByTime(ms));

    type Document = "copy" | "server";

    /** Runs what the shell has injected, as the document that is open would. */
    async function runInjected(document: Document) {
      const replace = jest.fn();
      const reload = jest.fn();
      const html = {
        hasAttribute: (name: string) => name === "data-openmapx-stored-copy" && document === "copy",
      };
      for (const script of mockInjectedScripts.splice(0)) {
        if (!script.includes("location.")) continue;
        new Function("document", "location", script)(
          { documentElement: html, querySelector: () => null },
          { pathname: "/", replace, reload },
        );
      }
      for (const [path] of replace.mock.calls)
        await emitAsync(mockWebViewProps.onShouldStartLoadWithRequest, {
          url: new URL(path, hosted.uri).href,
          isTopFrame: true,
        });
      return { reloads: reload.mock.calls.length };
    }

    async function finishLoad(document: Document) {
      await emitAsync(mockWebViewProps.onLoadStart);
      await emitAsync(mockWebViewProps.onLoadEnd);
      return runInjected(document);
    }

    /** Opens the app with a document. A phone that has not said anything about its network yet is `null`. */
    async function load(connected: boolean | null, document: Document) {
      jest.spyOn(NetInfo, "addEventListener").mockImplementation((listener) => {
        setConnected = (isConnected) => listener({ isConnected } as NetInfoState);
        if (connected !== null) setConnected(connected);
        return () => undefined;
      });
      await renderApp();
      const nonce = nonceIn(bootstrap());
      jest.useFakeTimers();
      await finishLoad(document);
      return (protocolVersion: number) =>
        post(nonce, {
          type: "web.hello",
          payload: {
            webBuildId: "copy",
            minProtocolVersion: protocolVersion,
            maxProtocolVersion: protocolVersion,
          },
        });
    }

    async function waitForBuiltInMap(document: Document) {
      await wait(20_000);
      expect(await runInjected(document)).toEqual({ reloads: 0 });
      const builtIn = mockWebViewProps.source;
      expect(builtIn).toHaveProperty("html");
      await wait(60_000);
      await runInjected(document);
      expect(mockWebViewProps.source).toBe(builtIn);
    }

    afterEach(() => jest.useRealTimers());

    it("gives way to the built-in map when a stored copy never says hello", async () => {
      await load(false, "copy");
      expect(mockWebViewProps.source).toEqual(hosted);
      await waitForBuiltInMap("copy");
    });

    it("gives way to the built-in map when a stored copy is of another version", async () => {
      const sayHello = await load(false, "copy");
      await sayHello(MOBILE_PROTOCOL_MAX + 1);
      await waitForBuiltInMap("copy");
    });

    it("gives way also when the phone says only later that it is offline", async () => {
      await load(null, "copy");
      await wait(5_000);
      await act(async () => setConnected(false));
      await waitForBuiltInMap("copy");
    });

    it("gives way also when the phone has a network but the server does not answer", async () => {
      await load(true, "copy");
      await waitForBuiltInMap("copy");
    });

    it("stays when a stored copy says hello late", async () => {
      const sayHello = await load(true, "copy");
      await wait(15_000);
      await sayHello(MOBILE_PROTOCOL_MAX);
      await wait(60_000);
      expect(await runInjected("copy")).toEqual({ reloads: 0 });
      expect(mockWebViewProps.source).toEqual(hosted);
    });

    it("asks the server once when the network returns to a stored copy", async () => {
      await load(false, "copy");
      await act(async () => setConnected(true));
      await wait(20_000);
      expect(await runInjected("copy")).toEqual({ reloads: 1 });
      expect(mockWebViewProps.source).toEqual(hosted);
      // The network is there, but the server still does not answer.
      await finishLoad("copy");
      await waitForBuiltInMap("copy");
    });

    it.each([
      ["with a network", true],
      ["without a word about the network", null],
    ])("leaves a page of the server alone, such as a sign-in, %s", async (_name, connected) => {
      await load(connected, "server");
      const page = bootstrap();
      await act(async () => setConnected(false));
      await wait(60_000);
      await act(async () => setConnected(true));
      await wait(60_000);
      expect(await runInjected("server")).toEqual({ reloads: 0 });
      expect(mockWebViewProps.source).toEqual(hosted);
      expect(bootstrap()).toBe(page);
    });
  });

  it("publishes a channel nonce to the main frame only", async () => {
    await renderApp();

    expect(mockWebViewProps.injectedJavaScriptBeforeContentLoadedForMainFrameOnly).toBe(true);
    expect(mockWebViewProps.injectedJavaScriptForMainFrameOnly).toBe(true);
    expect(nonceIn(bootstrap())).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });

  it("publishes the nonce and nothing else", async () => {
    await renderApp();
    const script = bootstrap();

    expect(script).toContain("__OPENMAPX_MOBILE_CHANNEL__");
    for (const forbidden of ["fetch", "eval", "token", "invoke", "sessionId"]) {
      expect(script).not.toContain(forbidden);
    }
  });

  it("keeps the published nonce stable while a document is loading", async () => {
    await renderApp();
    const before = nonceIn(bootstrap());

    await emitAsync(mockWebViewProps.onLoadStart);

    expect(nonceIn(bootstrap())).toBe(before);
  });

  it("keeps the negotiated channel across Android's same-document history reports", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, {
      nativeEvent: { loading: true, openmapxDocumentStart: true },
    });
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "web-build-1",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    await emitAsync(mockWebViewProps.onLoadEnd);
    // An allowed request may produce a download/204 and never commit.
    await emitAsync(mockWebViewProps.onShouldStartLoadWithRequest, {
      url: "https://openmapx.com/download",
    });

    // `replaceState` after the page finished: Android reports it as a load
    // start with `loading: false`.
    await emitAsync(mockWebViewProps.onLoadStart, {
      nativeEvent: { loading: true, openmapxDocumentStart: false },
    });
    await post(nonce, {
      messageId: "probe-after-history",
      type: "voice.probe",
      payload: {},
    });

    // Still the page's channel: the command reaches dispatch and is answered,
    // rather than being dropped as coming from an unknown document.
    const reply = decodedMessages().find((message) => message.type === "voice.availability");
    expect(reply?.payload).toMatchObject({ forMessageId: "probe-after-history" });
  });

  it("ignores duplicate Android start/end reports without losing the page channel", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, {
      nativeEvent: { loading: true, openmapxDocumentStart: true },
    });
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "lifecycle-test",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    // Android can report history while the real document is still loading.
    await emitAsync(mockWebViewProps.onLoadStart, {
      nativeEvent: { loading: true, openmapxDocumentStart: false },
    });
    await post(nonce, {
      messageId: "probe-after-duplicate-start",
      type: "voice.probe",
      payload: {},
    });
    expect(
      decodedMessages().some(
        (message) =>
          message.type === "voice.availability" &&
          message.payload?.forMessageId === "probe-after-duplicate-start",
      ),
    ).toBe(true);
    await emitAsync(mockWebViewProps.onLoadEnd);
    const next = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, {
      nativeEvent: { loading: true, openmapxDocumentStart: false },
    });
    await emitAsync(mockWebViewProps.onLoadEnd);
    expect(nonceIn(bootstrap())).toBe(next);
    await emitAsync(mockWebViewProps.onLoadEnd);
    expect(nonceIn(bootstrap())).toBe(next);
    await emitAsync(mockWebViewProps.onLoadStart, {
      nativeEvent: { loading: true, openmapxDocumentStart: true },
    });
    await post(next, {
      messageId: "hello-real-reload",
      type: "web.hello",
      payload: {
        webBuildId: "reloaded",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    expect(
      decodedMessages().some(
        (message) =>
          message.type === "native.hello" && message.payload?.forMessageId === "hello-real-reload",
      ),
    ).toBe(true);
  });

  it.each(["android", "ios"] as const)(
    "resets document state for an allowed %s navigation during an unfinished load",
    async (platform) => {
      jest.replaceProperty(Platform, "OS", platform);
      const cancel = jest
        .spyOn(VoiceInputController.prototype, "cancel")
        .mockImplementation(() => {});
      const nonce = await hello();
      cancel.mockClear();
      await emitAsync(mockWebViewProps.onShouldStartLoadWithRequest, {
        url: "https://openmapx.com/settings",
        isTopFrame: true,
      });
      await emitAsync(mockWebViewProps.onLoadStart, {
        nativeEvent: { loading: false, openmapxDocumentStart: true },
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      await post(nonce, { messageId: "obsolete-document", type: "voice.probe", payload: {} });
      expect(decodedMessages().some((m) => m.payload?.forMessageId === "obsolete-document")).toBe(
        false,
      );
      // The in-flight script still has its published nonce, but its old
      // handshake and dedupe state must be gone. A fresh hello can reuse its ID.
      await post(nonce, {
        type: "web.hello",
        payload: {
          webBuildId: "replacement",
          minProtocolVersion: 1,
          maxProtocolVersion: MOBILE_PROTOCOL_MAX,
        },
      });
      expect(decodedMessages().filter((m) => m.type === "native.hello")).toHaveLength(2);
    },
  );

  it.each(["auth.open", "location.request"] as const)(
    "drops %s after an unfinished load reuses the published nonce",
    async (type) => {
      jest.replaceProperty(Platform, "OS", "android");
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const auth = jest.spyOn(SystemAuthSession.prototype, "open").mockImplementation(async () => {
        await pending;
        return {
          status: "ok",
          callbackCode: "c".repeat(43),
          state: "s".repeat(22),
          codeVerifier: "v".repeat(43),
        };
      });
      const locate = jest
        .spyOn(ForegroundLocationService.prototype, "getFix")
        .mockImplementation(async () => {
          await pending;
          return {
            status: "ok",
            fix: { coords: [13.4, 52.5], accuracy: 5, timestampMs: Date.now() },
          };
        });
      const nonce = await hello();
      const payload =
        type === "auth.open"
          ? { requestId: "login", purpose: "sign-in" }
          : { requestId: "fix", accuracy: "precise", timeoutMs: 30000, maxAgeMs: 0 };
      await post(nonce, { type, messageId: "pending", payload });
      expect(type === "auth.open" ? auth : locate).toHaveBeenCalledTimes(1);
      await emitAsync(mockWebViewProps.onShouldStartLoadWithRequest, {
        url: "https://openmapx.com/settings",
        isTopFrame: true,
      });
      expect(await handshake()).toBe(nonce);
      expect(decodedMessages().filter((m) => m.type === "native.hello")).toHaveLength(2);
      await act(async () => finish());
      expect(decodedMessages().filter((m) => m.payload?.forMessageId === "pending")).toEqual([]);
      await post(nonce, { type, messageId: "pending", payload });
      expect(decodedMessages().filter((m) => m.payload?.forMessageId === "pending")).toHaveLength(
        1,
      );
    },
  );

  it("does not suppress iOS document starts even without an Android navigation flag", async () => {
    jest.replaceProperty(Platform, "OS", "ios");
    const cancel = jest
      .spyOn(VoiceInputController.prototype, "cancel")
      .mockImplementation(() => {});
    const nonce = await hello();
    cancel.mockClear();
    await emitAsync(mockWebViewProps.onLoadStart);
    expect(cancel).toHaveBeenCalledTimes(1);
    await post(nonce, { messageId: "old-ios-document", type: "voice.probe", payload: {} });
    expect(decodedMessages().some((m) => m.payload?.forMessageId === "old-ios-document")).toBe(
      false,
    );
  });

  it("rejects the previous document nonce after a completed load and real reload", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const oldNonce = await hello();
    await emitAsync(mockWebViewProps.onLoadEnd);
    const nextNonce = nonceIn(bootstrap());
    expect(nextNonce).not.toBe(oldNonce);
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { openmapxDocumentStart: true } });
    await post(nextNonce, {
      messageId: "reload-hello",
      type: "web.hello",
      payload: {
        webBuildId: "new-document",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    await post(oldNonce, { messageId: "old-nonce", type: "voice.probe", payload: {} });
    expect(decodedMessages().some((m) => m.payload?.forMessageId === "old-nonce")).toBe(false);
    await post(nextNonce, { messageId: "new-nonce", type: "voice.probe", payload: {} });
    expect(decodedMessages()).toContainEqual(
      expect.objectContaining({
        type: "voice.availability",
        payload: { forMessageId: "new-nonce", available: false },
      }),
    );
  });

  it("fails closed when Android JS is paired with a stale APK, logging only once", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { loading: true } });
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { loading: true } });
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "stale-apk",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    expect(decodedMessages()).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("does not let a history finish erase a failed load or rotate its nonce", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const view = await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { openmapxDocumentStart: true } });
    await emitAsync(mockWebViewProps.onError);
    const retryNonce = nonceIn(bootstrap());
    expect(retryNonce).not.toBe(nonce);
    await emitAsync(mockWebViewProps.onLoadEnd);
    expect(nonceIn(bootstrap())).toBe(retryNonce);
    expect(view.queryByTestId("shell-loading")).toBeNull();
    expect(view.getByTestId("shell-state-load-error")).toBeTruthy();
  });

  it("uses a defensive canonical source object across shell renders", async () => {
    await renderApp();
    const source = mockWebViewProps.source;
    expect(source).toEqual({ uri: "https://openmapx.com/" });
    await emitAsync(mockWebViewProps.onLoadStart);
    await emitAsync(mockWebViewProps.onLoadEnd);
    expect(mockWebViewProps.source).toBe(source);
  });

  it("rejects an outside-origin command while forwarding the same valid command from the product", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const nonce = await hello();
    const message = {
      protocolVersion: MOBILE_PROTOCOL_MAX,
      channelNonce: nonce,
      sentAtMs: Date.now(),
      messageId: "prepare-origin",
      type: "session.prepare",
      payload: { startPackage: groundSessionFixture().payload.startPackage },
    };
    await emitAsync(mockWebViewProps.onMessage, {
      nativeEvent: { url: "https://evil.example/", data: JSON.stringify(message) },
    });
    expect(mockNavigation.coordinator.dispatch).not.toHaveBeenCalled();
    expect(
      decodedMessages().some((reply) => reply.payload?.forMessageId === "prepare-origin"),
    ).toBe(false);
    await post(nonce, message);
    expect(mockNavigation.coordinator.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "session.prepare", messageId: "prepare-origin" }),
    );
  });

  it("survives a non-string message on a negotiated channel", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    await hello();
    const before = [...decodedMessages()];

    await expect(
      emitAsync(mockWebViewProps.onMessage, {
        nativeEvent: { url: "https://openmapx.com/", data: undefined },
      }),
    ).resolves.toBeUndefined();
    expect(mockNavigation.coordinator.dispatch).not.toHaveBeenCalled();
    expect(decodedMessages()).toEqual(before);
  });

  it("advertises no native navigation mode when the foreground graph could not be composed", async () => {
    await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart);

    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "web-build-1",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });

    const hello = decodedMessages().find((message) => message.type === "native.hello");
    expect(hello?.payload?.capabilities).toMatchObject({
      groundNavigation: false,
      transitNavigation: false,
    });
  });

  it("rejects a navigation command it cannot run instead of accepting and discarding it", async () => {
    await renderApp();
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart);
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "web-build-1",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });

    await post(nonce, {
      messageId: "prepare-1",
      type: "session.prepare",
      payload: { startPackage: groundSessionFixture().payload.startPackage },
    });

    const error = decodedMessages().find((message) => message.type === "native.error");
    expect(error?.payload).toEqual({
      code: "unsupported-capability",
      forMessageId: "prepare-1",
    });
  });

  let shellView: Awaited<ReturnType<typeof renderApp>>;
  const handshake = async (maxProtocolVersion = MOBILE_PROTOCOL_MAX) => {
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { openmapxDocumentStart: true } });
    await post(nonce, {
      type: "web.hello",
      protocolVersion: maxProtocolVersion,
      payload: {
        webBuildId: "web-build-1",
        minProtocolVersion: 1,
        maxProtocolVersion,
      },
    });
    return nonce;
  };

  const hello = async (maxProtocolVersion = MOBILE_PROTOCOL_MAX) => {
    shellView = await renderApp();
    return handshake(maxProtocolVersion);
  };

  it.each(["hosted", "bundled"])(
    "keeps Resume on the %s map until the user accepts",
    async (mode) => {
      mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
      mockRecoveryController.reconcile.mockResolvedValue("resume-required");
      const view = await renderApp();
      if (mode === "bundled") {
        await emitAsync(mockWebViewProps.onError);
        expect(mockWebViewProps.source).toMatchObject({ baseUrl: "about:blank" });
        await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { url: "about:blank" } });
        await post(nonceIn(bootstrap()), {
          type: "web.hello",
          payload: {
            webBuildId: "bundled-offline",
            minProtocolVersion: MOBILE_PROTOCOL_MIN,
            maxProtocolVersion: MOBILE_PROTOCOL_MAX,
          },
        });
      } else {
        await handshake();
      }
      await emitAsync(mockWebViewProps.onLoadEnd);
      expect(view.getByTestId("shell-state-resume-offer")).toBeTruthy();
      expect(mockRecoveryController.resume).not.toHaveBeenCalled();

      await fireEvent.press(view.getByTestId("shell-action-resume"));
      expect(mockRecoveryController.resume).toHaveBeenCalledTimes(1);
      expect(view.queryByTestId("shell-state-resume-offer")).toBeNull();
    },
  );

  it("drops a pending default-server handoff and refuses a new one on the added server", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue(emptyInbox());
    await appDb.execAsync(
      "INSERT INTO instances VALUES ('https://other.example','other.example',1,1)",
    );
    let finish!: (result: SystemAuthResult) => void;
    const pending = new Promise<SystemAuthResult>((resolve) => {
      finish = resolve;
    });
    const open = jest.spyOn(SystemAuthSession.prototype, "open").mockReturnValueOnce(pending);
    const request = {
      type: "auth.open",
      messageId: "auth-1",
      payload: { requestId: "auth-attempt", purpose: "sign-in" },
    };
    const view = await renderApp();
    await post(await handshake(), request);
    expect(open).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("https://other.example"));
    expect(mockWebViewProps.source).toEqual({ uri: "https://other.example/" });
    const next = await handshake();
    await act(async () =>
      finish({
        status: "ok",
        callbackCode: "c".repeat(43),
        state: "s".repeat(22),
        codeVerifier: "v".repeat(43),
      }),
    );
    const results = () => decodedMessages().filter((m) => m.type === "auth.result");
    expect(results()).toEqual([]);
    await post(next, request);
    expect(results().map((m) => m.payload)).toEqual([
      { requestId: "auth-attempt", forMessageId: "auth-1", status: "unsupported" },
    ]);
  });

  it("keeps Close and Cancel below the Android status bar in Servers", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    jest.replaceProperty(StatusBar, "currentHeight", 42);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    const close = view.getByRole("button", { name: "Close" });
    expect(StyleSheet.flatten(close.parent?.parent?.props.contentContainerStyle).paddingTop).toBe(
      54,
    );
    await fireEvent.press(view.getByText("Add server"));
    const cancel = view.getByRole("button", { name: "Cancel" });
    expect(StyleSheet.flatten(cancel.parent?.parent?.props.contentContainerStyle).paddingTop).toBe(
      54,
    );
    await fireEvent.press(cancel);
    await fireEvent.press(view.getByRole("button", { name: "Close" }));
    expect(view.queryByText("Add server")).toBeNull();
  });

  it("checks before confirmation, remounts on the selected origin and consumes the launch URL once", async () => {
    const fetch = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ status: "ok", mobileProtocol: MOBILE_PROTOCOL_MAX })),
      );
    jest.replaceProperty(Platform, "OS", "android");
    jest.spyOn(Linking, "getInitialURL").mockResolvedValue("geo:48.137,11.575");
    let receiveUrl!: (event: { url: string }) => void;
    jest.spyOn(Linking, "addEventListener").mockImplementation((_type, handler) => {
      receiveUrl = handler;
      return { remove: jest.fn() } as unknown as ReturnType<typeof Linking.addEventListener>;
    });
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue(emptyInbox());
    const view = await renderApp();
    const links = () => decodedMessages().filter((m) => m.type === "deep-link.open");
    await handshake();
    expect(links()).toHaveLength(1);
    expect(deepLinkAt(links()[0])).toBe("48.137,11.575");
    const previous = mockWebViewProps.injectedJavaScriptBeforeContentLoaded;
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("Add server"));
    await fireEvent.changeText(view.getByTestId("server-address"), "bücher.example");
    await fireEvent.press(view.getByText("Check server"));
    expect(view.getByText(/Use Punycode/)).toBeTruthy();
    await fireEvent.changeText(view.getByTestId("server-address"), "openmapx.com:8443");
    await fireEvent.press(view.getByText("Check server"));
    expect(fetch).not.toHaveBeenCalled();
    expect(view.getByText(/Different ports/)).toBeTruthy();
    await fireEvent.changeText(view.getByTestId("server-address"), "Maps.Example.org/");
    await fireEvent.press(view.getByText("Check server"));
    expect(view.getByText("https://maps.example.org")).toBeTruthy();
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    await fireEvent.press(view.getByText("Use server"));
    expect(mockWebViewProps.source).toEqual({ uri: "https://maps.example.org/" });
    expect(mockWebViewProps.originWhitelist).toEqual(["*"]);
    expect(mockWebViewProps.injectedJavaScriptBeforeContentLoaded).not.toBe(previous);
    expect(mockCreateForegroundNavigation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webOrigin: "https://maps.example.org",
        apiOrigin: "https://maps.example.org",
      }),
    );
    await handshake();
    expect(decodedMessages().filter((m) => m.type === "native.hello")).toHaveLength(2);
    expect(links()).toHaveLength(1);
    await view.unmount();
    const restarted = await renderApp();
    expect(mockWebViewProps.source).toEqual({ uri: "https://maps.example.org/" });
    await handshake();
    expect(decodedMessages().filter((m) => m.type === "native.hello")).toHaveLength(3);
    expect(links()).toHaveLength(1);
    expect(Linking.getInitialURL).toHaveBeenCalledTimes(1);
    await act(async () => receiveUrl({ url: "geo:52.52,13.405" }));
    expect(links()).toHaveLength(2);
    expect(deepLinkAt(links()[1])).toBe("52.52,13.405");
    await fireEvent.press(restarted.getByTestId("open-servers"));
    await fireEvent.press(restarted.getByText("https://openmapx.com"));
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
  });

  it("announces Android inbox content once the handshake completes", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    let activate: (() => void) | undefined;
    jest.spyOn(AppState, "addEventListener").mockImplementation((type, handler) => {
      if (type === "change") activate = () => handler("active");
      return { remove: jest.fn() };
    });
    const alert = jest.spyOn(Alert, "alert");
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue({
      available: async () => true,
      list: async () => [
        {
          id: "f386e706-b728-40a3-9554-881d0ff0958a",
          kind: "text",
          name: "Shared trip",
          createdAtMs: 1,
          byteLength: 500,
        },
      ],
      read: jest.fn(),
      complete: jest.fn(),
      listen: () => () => undefined,
    });
    try {
      await hello();
      await act(async () => activate?.());
      expect(
        decodedMessages().find((message) => message.type === "native.hello")?.payload
          ?.selectedProtocolVersion,
      ).toBe(MOBILE_PROTOCOL_MAX);
      expect(decodedMessages().find((message) => message.type === "intake.changed")).toMatchObject({
        type: "intake.changed",
        payload: { pendingCount: 1 },
      });
      expect(alert).not.toHaveBeenCalled();
    } finally {
      await shellView?.unmount();
    }
  });

  it.each(["failed", "feasibility", "idle", "active", "storage-failed"])(
    "checks intake authority when navigation is %s",
    async (state) => {
      const complete = jest.fn();
      jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue({
        available: async () => true,
        list: async () => [
          {
            id: "f386e706-b728-40a3-9554-881d0ff0958a",
            kind: "text",
            name: "Shared location",
            createdAtMs: 1,
            byteLength: 6,
          },
        ],
        read: jest.fn(),
        complete,
        listen: () => () => undefined,
      });
      if (state === "feasibility")
        mockManifest = { ...RELEASE_MANIFEST, release: false, feasibilityMode: true };
      if (["idle", "active", "storage-failed"].includes(state))
        mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
      if (state === "active")
        mockNavigation.activeSession.mockResolvedValue({ sessionId: "active-trip" });
      const nonce = await hello();
      if (state === "storage-failed")
        mockNavigation.activeSession.mockRejectedValue(new Error("storage unavailable"));
      await post(nonce, { messageId: "list-authority", type: "intake.list", payload: {} });
      const reply = decodedMessages().find((m) => m.payload?.forMessageId === "list-authority");
      if (state === "failed" || state === "storage-failed") {
        expect(reply).toMatchObject({
          type: "native.error",
          payload: { code: "navigation-unavailable" },
        });
      } else {
        expect(reply).toMatchObject({
          type: "intake.items",
          payload: { canApply: state !== "active" },
        });
      }
      if (["failed", "storage-failed", "active"].includes(state)) {
        await post(nonce, {
          messageId: "complete-authority",
          type: "intake.complete",
          payload: { id: "f386e706-b728-40a3-9554-881d0ff0958a", disposition: "opened" },
        });
        expect(complete).not.toHaveBeenCalled();
      }
      await shellView.unmount();
    },
  );

  it("keeps an empty inbox quiet when navigation initialization failed", async () => {
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue({
      available: async () => true,
      list: async () => [],
      read: jest.fn(),
      complete: jest.fn(),
      listen: () => () => undefined,
    });
    const nonce = await hello();
    await post(nonce, { messageId: "empty-unavailable", type: "intake.list", payload: {} });
    expect(
      decodedMessages().find((m) => m.payload?.forMessageId === "empty-unavailable"),
    ).toMatchObject({ type: "intake.items", payload: { items: [], canApply: false } });
    await shellView.unmount();
  });

  it("advertises the navigation graph in the hello", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    await hello();

    const reply = decodedMessages().find((message) => message.type === "native.hello");
    expect(reply?.payload?.selectedProtocolVersion).toBe(MOBILE_PROTOCOL_MAX);
    expect(reply?.payload?.capabilities).toMatchObject(NAVIGATION_CAPABILITIES);
    expect(mockCreateForegroundNavigation).toHaveBeenCalledTimes(1);
    expect(mockCreateForegroundNavigation.mock.calls[0]?.[0]).toMatchObject({
      apiOrigin: "https://openmapx.com",
    });
  });

  it("dispatches intake and voice independently of the navigation command queue", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const intake = jest.spyOn(IntakeController.prototype, "dispatch").mockResolvedValue();
    jest.spyOn(VoiceInputController.prototype, "isAvailable").mockReturnValue(false);
    const nonce = await hello();
    mockNavigation.coordinator.dispatch.mockImplementation(() => new Promise(() => {}));
    await post(nonce, { messageId: "intake-1", type: "intake.list", payload: {} });
    await post(nonce, { messageId: "probe-after-intake", type: "voice.probe", payload: {} });
    expect(intake).toHaveBeenCalledWith(expect.objectContaining({ type: "intake.list" }));
    expect(decodedMessages()).toContainEqual(
      expect.objectContaining({
        type: "voice.availability",
        payload: { forMessageId: "probe-after-intake", available: false },
      }),
    );
    expect(mockNavigation.coordinator.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "answers voice probes with availability %s outside navigation",
    async (available) => {
      mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
      jest.spyOn(VoiceInputController.prototype, "isAvailable").mockReturnValue(available);
      const nonce = await hello();
      mockNavigation.coordinator.dispatch.mockImplementation(() => new Promise(() => {}));
      await post(nonce, { messageId: "probe-1", type: "voice.probe", payload: {} });
      expect(decodedMessages()).toContainEqual(
        expect.objectContaining({
          type: "voice.availability",
          payload: { forMessageId: "probe-1", available },
        }),
      );
      expect(mockNavigation.coordinator.dispatch).not.toHaveBeenCalled();
    },
  );

  it("drops a file from before a new handshake", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const discard = jest.spyOn(FileSaveController.prototype, "discard");
    const nonce = await hello();
    discard.mockClear();
    // The page does this without a new document when the account changes.
    await post(nonce, {
      messageId: "hello-2",
      type: "web.hello",
      payload: {
        webBuildId: "web-build-1",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("saves files outside the navigation queue, which an open dialog must not hold up", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    jest.spyOn(FileSaveController.prototype, "available").mockReturnValue(true);
    const dispatch = jest.spyOn(FileSaveController.prototype, "dispatch").mockResolvedValue();
    const nonce = await hello();
    const reply = decodedMessages().find((message) => message.type === "native.hello");
    expect(reply?.payload?.capabilities).toMatchObject({ fileSave: true });
    const payload = { name: "Trip.gpx", byteLength: 3 };
    await post(nonce, { messageId: "save-1", type: "export.save", payload });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "export.save", payload }),
    );
    expect(mockNavigation.coordinator.dispatch).not.toHaveBeenCalled();
  });

  it("dispatches voice commands outside navigation serialization", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const start = jest.spyOn(VoiceInputController.prototype, "start").mockResolvedValue();
    const stop = jest.spyOn(VoiceInputController.prototype, "stop").mockImplementation(() => {});
    const cancel = jest
      .spyOn(VoiceInputController.prototype, "cancel")
      .mockImplementation(() => {});
    const nonce = await hello();
    mockNavigation.coordinator.dispatch.mockImplementation(() => new Promise(() => {}));
    await fireEvent(shellView.getByTestId("product-shell"), "touchStart");
    await post(nonce, {
      messageId: "voice-1",
      type: "voice.start",
      payload: { requestId: "r", locale: "en-US" },
    });
    await post(nonce, { messageId: "voice-2", type: "voice.stop", payload: { requestId: "r" } });
    await post(nonce, { messageId: "voice-3", type: "voice.cancel", payload: { requestId: "r" } });
    expect(start).toHaveBeenCalledWith("r", "en-US");
    expect(stop).toHaveBeenCalledWith("r");
    expect(cancel).toHaveBeenCalledWith("r");
    expect(mockNavigation.coordinator.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a voice start that no observed touch preceded, and admits one per touch", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const start = jest.spyOn(VoiceInputController.prototype, "start").mockResolvedValue();
    const nonce = await hello();
    await post(nonce, {
      messageId: "voice-untouched",
      type: "voice.start",
      payload: { requestId: "r0", locale: "en-US" },
    });
    expect(start).not.toHaveBeenCalled();
    expect(decodedMessages()).toContainEqual(
      expect.objectContaining({
        type: "voice.event",
        payload: { requestId: "r0", state: "error", error: "generic" },
      }),
    );
    await fireEvent(shellView.getByTestId("product-shell"), "touchStart");
    await post(nonce, {
      messageId: "voice-touched",
      type: "voice.start",
      payload: { requestId: "r1", locale: "en-US" },
    });
    await post(nonce, {
      messageId: "voice-again",
      type: "voice.start",
      payload: { requestId: "r2", locale: "en-US" },
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith("r1", "en-US");
  });

  it("disposes the navigation graph when the app unmounts", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const view = await renderApp();
    await act(async () => undefined);

    await act(async () => {
      await view.unmount();
    });

    expect(mockNavigation.dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps a live shell when React runs its effects again without a remount", async () => {
    // Each composition gets its own graph, so the test can tell them apart.
    const graphs: Array<{ dispatch: jest.Mock; dispose: jest.Mock }> = [];
    mockCreateForegroundNavigation.mockImplementation(async () => {
      const graph = {
        ...mockNavigation,
        dispatch: jest.fn(async () => undefined),
        dispose: jest.fn(),
      };
      graphs.push(graph);
      return graph;
    });
    resetRuntimeConfigCache();
    // Strict Mode runs every effect's cleanup and set-up once more after the
    // first commit, as a Fast Refresh does after an edit.
    const view = await render(<App />, { wrapper: StrictMode });
    await act(async () => undefined);
    const nonce = nonceIn(bootstrap());
    await emitAsync(mockWebViewProps.onLoadStart, { nativeEvent: { openmapxDocumentStart: true } });
    await post(nonce, {
      type: "web.hello",
      payload: {
        webBuildId: "web-build-1",
        minProtocolVersion: 1,
        maxProtocolVersion: MOBILE_PROTOCOL_MAX,
      },
    });
    await post(nonce, {
      messageId: "prepare-1",
      type: "session.prepare",
      payload: { startPackage: groundSessionFixture().payload.startPackage },
    });

    const live = graphs.filter((graph) => graph.dispatch.mock.calls.length > 0);
    expect(live).toHaveLength(1);
    expect(live[0]?.dispose).not.toHaveBeenCalled();

    await act(async () => {
      await view.unmount();
    });
    expect(live[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it("admits voice without a touch while a screen reader is on, until it is turned off", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const start = jest.spyOn(VoiceInputController.prototype, "start").mockResolvedValue();
    jest.spyOn(AccessibilityInfo, "isScreenReaderEnabled").mockResolvedValue(true);
    let screenReaderChanged: ((enabled: boolean) => void) | undefined;
    const remove = jest.fn();
    const listen = (event: string, handler: (enabled: boolean) => void) => {
      if (event === "screenReaderChanged") screenReaderChanged = handler;
      return { remove };
    };
    // The shell subscribes to one event and only ever removes the subscription.
    jest
      .spyOn(AccessibilityInfo, "addEventListener")
      .mockImplementation(listen as unknown as typeof AccessibilityInfo.addEventListener);
    const nonce = await hello();
    await post(nonce, {
      messageId: "voice-screen-reader",
      type: "voice.start",
      payload: { requestId: "r1", locale: "en-US" },
    });
    expect(start).toHaveBeenCalledWith("r1", "en-US");

    await act(async () => screenReaderChanged?.(false));
    await post(nonce, {
      messageId: "voice-screen-reader-off",
      type: "voice.start",
      payload: { requestId: "r2", locale: "en-US" },
    });
    expect(start).toHaveBeenCalledTimes(1);

    await act(async () => {
      await shellView.unmount();
    });
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe("App navigation interception", () => {
  // Both platform wrappers run this helper before the app's callback.
  const decide = (url: string) => {
    const load = jest.fn();
    const canOpen = jest.spyOn(Linking, "canOpenURL").mockResolvedValue(true);
    const handle = createOnShouldStartLoadWithRequest(
      load,
      mockWebViewProps.originWhitelist as string[],
      mockWebViewProps.onShouldStartLoadWithRequest as (request: { url: string }) => boolean,
    );
    handle({ nativeEvent: { url } } as Parameters<typeof handle>[0]);
    expect(canOpen).not.toHaveBeenCalled();
    return load.mock.calls[0]?.[0];
  };

  it("only allows the inline document while showing the bundled map", async () => {
    await renderApp();
    await act(async () => (mockWebViewProps.onError as () => void)());
    expect(decide("about:blank")).toBe(true);
    for (const url of [
      "https://openmapx.com/",
      "https://other.example/",
      "file:///test",
      "about:blank#x",
      "data:text/html,test",
    ]) {
      expect(decide(url)).toBe(false);
    }
    expect(Linking.openURL).not.toHaveBeenCalled();
    expect(decide("https://openmaptiles.org/")).toBe(false);
    expect(Linking.openURL).toHaveBeenCalledWith("https://openmaptiles.org/");
  });

  it("loads a product URL in the WebView without touching the system browser", async () => {
    await renderApp();
    expect(decide("https://openmapx.com/directions?q=x")).toBe(true);
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("hands an external link to the operating system and blocks the load", async () => {
    await renderApp();
    expect(decide("https://www.openstreetmap.org/copyright")).toBe(false);
    expect(Linking.openURL).toHaveBeenCalledWith("https://www.openstreetmap.org/copyright");
  });

  it("never renders a lookalike host, but treats it as an ordinary external link", async () => {
    await renderApp();
    // A different host is exactly that: the WebView refuses it, and the system
    // browser is the right place for a link the user tapped.
    expect(decide("https://openmapx.com.evil.example/")).toBe(false);
    expect(Linking.openURL).toHaveBeenCalledWith("https://openmapx.com.evil.example/");
  });

  it.each([
    "external-app://launch",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,owned",
    "blob:https://openmapx.com/1234",
    "https://user:pass@openmapx.com/",
    "http://openmapx.com/directions",
  ])("blocks %s outright and never hands it to the OS", async (url) => {
    await renderApp();
    expect(decide(url)).toBe(false);
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("routes a popup through the same policy", async () => {
    await renderApp();
    (mockWebViewProps.onOpenWindow as (event: { nativeEvent: { targetUrl: string } }) => void)({
      nativeEvent: { targetUrl: "https://www.openstreetmap.org/about" },
    });
    expect(Linking.openURL).toHaveBeenCalledWith("https://www.openstreetmap.org/about");
  });

  it("swallows a rejected system handoff instead of crashing", async () => {
    jest.spyOn(Linking, "openURL").mockRejectedValue(new Error("no handler"));
    await renderApp();
    expect(() => decide("mailto:hello@openmapx.com")).not.toThrow();
  });
});

describe("App load states", () => {
  /** WebView callbacks change React state, so they must run inside `act`. */
  const emit = async (handler: unknown) => {
    await act(async () => {
      (handler as () => void)();
    });
  };

  it("shows the loading overlay until the page finishes loading", async () => {
    const view = await renderApp();
    expect(view.getByTestId("shell-loading")).toBeTruthy();
    await emit(mockWebViewProps.onLoadEnd);
    expect(view.queryByTestId("shell-loading")).toBeNull();
  });

  it("does not cover a loaded Android page again for a same-document history change", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const view = await renderApp();
    await emit(mockWebViewProps.onLoadEnd);
    await act(async () => {
      (mockWebViewProps.onLoadStart as (event: unknown) => void)({
        nativeEvent: { loading: false, openmapxDocumentStart: false },
      });
    });
    expect(view.queryByTestId("shell-loading")).toBeNull();
  });

  it("treats an HTTP error as a failed load", async () => {
    const view = await renderApp();
    await emit(mockWebViewProps.onHttpError);
    expect(view.getByTestId("shell-state-load-error")).toBeTruthy();
  });

  it("keeps a failed load failed until retry returns it to loading", async () => {
    const view = await renderApp();
    await emit(mockWebViewProps.onError);
    expect(view.getByTestId("shell-state-load-error")).toBeTruthy();
    expect(view.getByTestId("shell-action-retry")).toBeTruthy();
    await emit(mockWebViewProps.onLoadEnd);
    expect(view.getByTestId("shell-state-load-error")).toBeTruthy();
    await fireEvent.press(view.getByTestId("shell-action-retry"));
    expect(view.getByTestId("shell-loading")).toBeTruthy();
    expect(view.queryByTestId("shell-state-load-error")).toBeNull();
  });
});

describe("App navigation recovery composition", () => {
  // Recovery is part of the navigation composition.
  beforeEach(() => mockCreateForegroundNavigation.mockResolvedValue(mockNavigation));

  it("derives an already-running process-death session before explaining a page failure", async () => {
    mockRecoveryController.reconcile.mockResolvedValue("session-started");
    const view = await renderApp();
    await act(async () => undefined);

    expect(mockRecoveryController.reconcile).toHaveBeenCalledTimes(1);
    await act(async () => {
      (mockWebViewProps.onError as () => void)();
    });
    expect(view.getByTestId("shell-state-offline-navigating")).toBeTruthy();
  });

  it("ends a permission-lost session through the recovery authority", async () => {
    mockRecoveryController.reconcile.mockResolvedValue("permission-lost");
    const view = await renderApp();
    await act(async () => undefined);

    expect(view.getByTestId("shell-state-permission-lost")).toBeTruthy();
    await act(async () => {
      await fireEvent.press(view.getByTestId("shell-action-end"));
    });

    expect(mockRecoveryController.end).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId("shell-state-permission-lost")).toBeNull();
  });

  it("says so when the recovery screen cannot end the trip, and keeps the screen", async () => {
    const alert = jest.spyOn(Alert, "alert");
    mockRecoveryController.reconcile.mockResolvedValue("permission-lost");
    mockRecoveryController.end.mockRejectedValueOnce(new Error("disk full"));
    const view = await renderApp();
    await act(async () => undefined);
    await act(async () => {
      await fireEvent.press(view.getByTestId("shell-action-end"));
    });

    expect(alert.mock.calls.at(-1)?.[0]).toContain("could not be ended");
    expect(view.getByTestId("shell-state-permission-lost")).toBeTruthy();
  });
});

describe("App feasibility surface", () => {
  it("is absent from a build without the feasibility flag", async () => {
    const view = await renderApp();
    expect(view.queryByTestId("feasibility-overlay")).toBeNull();
  });

  it("is present only when the build enabled it", async () => {
    mockManifest = { ...RELEASE_MANIFEST, release: false, feasibilityMode: true };
    const view = await renderApp();
    expect(view.getByTestId("feasibility-overlay")).toBeTruthy();
    expect(mockCreateForegroundNavigation).not.toHaveBeenCalled();
    expect(mockRecoveryController.reconcile).not.toHaveBeenCalled();
  });
});

describe("App fatal configuration", () => {
  it.each([undefined, {}, { ...RELEASE_MANIFEST, webOrigin: "https://openmapx.com/path" }])(
    "shows an unrecoverable state for the malformed manifest %p",
    async (value) => {
      mockManifest = value;
      const view = await renderApp();
      expect(view.getByTestId("shell-state-fatal-config")).toBeTruthy();
      expect(view.queryByTestId("product-webview")).toBeNull();
      expect(view.queryByTestId("shell-action-retry")).toBeNull();
    },
  );
});

it("requires native confirmation before ending the exact cold-launch surface owner", async () => {
  const alert = jest.spyOn(Alert, "alert");
  mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
  mockNavigation.activeSession.mockResolvedValue({
    sessionId: "session-1",
    revision: 1,
    kind: "ground",
  });
  jest
    .spyOn(Linking, "getInitialURL")
    .mockResolvedValue("openmapx:///navigation/end?sessionId=session-1");
  await renderApp();
  expect(alert).toHaveBeenCalled();
  expect(mockNavigation.coordinator.stopNatively).not.toHaveBeenCalled();
  const buttons = alert.mock.calls.at(-1)?.[2];
  await act(async () => buttons?.find((b) => b.style === "destructive")?.onPress?.());
  expect(mockNavigation.coordinator.stopNatively).toHaveBeenCalledWith("session-1");
  expect(alert).toHaveBeenCalledTimes(1);
});
it("says so when a confirmed surface End could not end the trip", async () => {
  const alert = jest.spyOn(Alert, "alert");
  mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
  mockNavigation.activeSession.mockResolvedValue({
    sessionId: "session-1",
    revision: 1,
    kind: "ground",
  });
  mockNavigation.coordinator.stopNatively.mockRejectedValueOnce(new Error("disk full"));
  jest
    .spyOn(Linking, "getInitialURL")
    .mockResolvedValue("openmapx:///navigation/end?sessionId=session-1");
  await renderApp();
  const buttons = alert.mock.calls.at(-1)?.[2];
  await act(async () => buttons?.find((b) => b.style === "destructive")?.onPress?.());
  expect(alert.mock.calls.at(-1)?.[0]).toContain("could not be ended");
});
it("does not offer an old End action against a newer session", async () => {
  const alert = jest.spyOn(Alert, "alert");
  mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
  mockNavigation.activeSession.mockResolvedValue({
    sessionId: "new-session",
    revision: 1,
    kind: "ground",
  });
  jest
    .spyOn(Linking, "getInitialURL")
    .mockResolvedValue("openmapx:///navigation/end?sessionId=old-session");
  await renderApp();
  expect(alert.mock.calls.at(-1)?.[0]).toContain("ended");
  expect(mockNavigation.coordinator.stopNatively).not.toHaveBeenCalled();
});
it("explains a surface End action when the navigation layer cannot load", async () => {
  const alert = jest.spyOn(Alert, "alert");
  jest
    .spyOn(Linking, "getInitialURL")
    .mockResolvedValue("openmapx:///navigation/end?sessionId=session-1");
  await renderApp();
  expect(alert.mock.calls.at(-1)?.[0]).toContain("unavailable");
  expect(mockNavigation.coordinator.stopNatively).not.toHaveBeenCalled();
});
it("confirms a warm surface End without waiting for the web bridge", async () => {
  const alert = jest.spyOn(Alert, "alert");
  let receiveUrl!: (event: { url: string }) => void;
  jest.spyOn(Linking, "addEventListener").mockImplementation((_type, handler) => {
    receiveUrl = handler;
    return { remove: jest.fn() } as unknown as ReturnType<typeof Linking.addEventListener>;
  });
  mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
  mockNavigation.activeSession.mockResolvedValue({
    sessionId: "session-1",
    revision: 1,
    kind: "ground",
  });
  await renderApp();
  await act(async () => receiveUrl({ url: "openmapx:///navigation/end?sessionId=session-1" }));
  expect(alert.mock.calls.at(-1)?.[1]).toContain("End this");
  expect(mockNavigation.coordinator.stopNatively).not.toHaveBeenCalled();
});
it("cancels voice on document replacement, load failure, visibility and teardown", async () => {
  const cancel = jest.spyOn(VoiceInputController.prototype, "cancel").mockImplementation(() => {});
  let change: ((status: "active" | "background" | "inactive") => void) | undefined;
  jest.spyOn(AppState, "addEventListener").mockImplementation((type, handler) => {
    if (type === "change") change = handler;
    return { remove: jest.fn() };
  });
  const view = await renderApp();
  await act(async () => change?.("active"));
  cancel.mockClear();
  await act(async () => (mockWebViewProps.onLoadStart as () => void)());
  expect(cancel).toHaveBeenCalledTimes(1);
  await act(async () => (mockWebViewProps.onError as () => void)());
  expect(cancel).toHaveBeenCalledTimes(2);
  await act(async () => change?.("inactive"));
  expect(cancel).toHaveBeenCalledTimes(3);
  await act(async () => change?.("background"));
  expect(cancel).toHaveBeenCalledTimes(4);
  await view.unmount();
  expect(cancel).toHaveBeenCalledTimes(5);
});

it("drops a file that was being handed over when its page goes away", async () => {
  const discard = jest.spyOn(FileSaveController.prototype, "discard");
  const view = await renderApp();
  discard.mockClear();
  await act(async () => (mockWebViewProps.onLoadStart as () => void)());
  expect(discard).toHaveBeenCalledTimes(1);
  await act(async () => (mockWebViewProps.onError as () => void)());
  expect(discard).toHaveBeenCalledTimes(2);
  await view.unmount();
  expect(discard).toHaveBeenCalledTimes(3);
});

describe("native diagnostic sharing", () => {
  async function showRecovery() {
    const view = await renderApp();
    expect(view.queryByTestId("shell-action-review-diagnostics")).toBeNull();
    await act(async () => (mockWebViewProps.onError as () => void)());
    return view;
  }

  it.each([true, false])(
    "Back closes a report before reaching the page or system (history %s)",
    async (canGoBack) => {
      jest.replaceProperty(Platform, "OS", "android");
      const handlers = new Set<() => boolean | null | undefined>();
      jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, handler) => {
        const callback = () => handler({} as never);
        handlers.add(callback);
        return {
          remove: () => {
            handlers.delete(callback);
          },
        };
      });
      const back = () => [...handlers].reverse().some((handler) => handler());
      const db = openTestDatabase();
      try {
        await migrateSessionSchema(db, 1000);
        jest.spyOn(storage, "getDatabase").mockResolvedValue(db);
        const view = await showRecovery();
        await act(async () => {
          (mockWebViewProps.onNavigationStateChange as (state: { canGoBack: boolean }) => void)({
            canGoBack,
          });
        });
        await fireEvent.press(view.getByTestId("shell-action-review-diagnostics"));
        expect(view.getByTestId("diagnostics-preview")).toBeTruthy();
        await act(async () => {
          expect(back()).toBe(true);
        });
        expect(view.queryByTestId("diagnostics-preview")).toBeNull();
        expect(mockInjectedScripts).not.toContain("<goBack>");
        expect(back()).toBe(canGoBack);
        expect(mockInjectedScripts.includes("<goBack>")).toBe(canGoBack);
      } finally {
        await db.closeAsync();
      }
    },
  );

  it.each([Share.dismissedAction, Share.sharedAction])(
    "hands only the exact reviewed text to the OS (%s)",
    async (action) => {
      const db = openTestDatabase();
      try {
        await migrateSessionSchema(db, 1_000);
        const repository = new SessionRepository(db, "https://openmapx.com");
        await repository.recordDiagnostic(
          "typed.error",
          { scope: "location-batch", type: "private token" },
          1_000,
        );
        const read = jest.spyOn(storage, "getDatabase").mockResolvedValue(db);
        const share = jest
          .spyOn(Share, "share")
          .mockResolvedValue({ action, activityType: undefined });
        const view = await showRecovery();
        const scriptsBeforeReview = [...mockInjectedScripts];
        expect(read).toHaveBeenCalledTimes(1);
        expect(share).not.toHaveBeenCalled();
        await fireEvent.press(view.getByTestId("shell-action-review-diagnostics"));
        const message: string = view.getByTestId("diagnostics-preview").props.children;
        expect(JSON.parse(message)).toMatchObject({
          screen: "load-error",
          errorsByScope: { "location-batch": 1 },
        });
        expect(message).not.toMatch(/private token|https|sessionId|file:/);
        expect(share).not.toHaveBeenCalled();
        await repository.recordDiagnostic("typed.error", { scope: "location-batch" }, 2_000);
        await fireEvent.press(view.getByTestId("diagnostics-share"));
        expect(share.mock.calls).toEqual([[{ message }]]);
        expect(view.queryByTestId("diagnostics-preview")).toBeNull();
        expect(mockInjectedScripts).toEqual(scriptsBeforeReview);
      } finally {
        await db.closeAsync();
      }
    },
  );

  it("can close the preview without sharing and recover from read and share failures", async () => {
    const db = openTestDatabase();
    try {
      await migrateSessionSchema(db, 1_000);
      const failure = new Error("/private/secret");
      jest
        .spyOn(storage, "getDatabase")
        .mockResolvedValueOnce(db)
        .mockRejectedValueOnce(failure)
        .mockResolvedValue(db);
      const share = jest.spyOn(Share, "share").mockRejectedValue(failure);
      const view = await showRecovery();
      const review = () => fireEvent.press(view.getByTestId("shell-action-review-diagnostics"));
      await review();
      expect(view.getByTestId("diagnostics-error")).toBeTruthy();
      expect(view.queryByTestId("diagnostics-share")).toBeNull();
      expect(JSON.stringify(view.toJSON())).not.toContain("/private/secret");
      await review();
      await fireEvent.press(view.getByTestId("diagnostics-close"));
      expect(share).not.toHaveBeenCalled();
      expect(view.queryByTestId("diagnostics-preview")).toBeNull();
      await review();
      await fireEvent.press(view.getByTestId("diagnostics-share"));
      expect(view.getByTestId("diagnostics-error")).toBeTruthy();
      expect(view.queryByTestId("diagnostics-preview")).toBeNull();
      expect(JSON.stringify(view.toJSON())).not.toContain("/private/secret");
      await fireEvent.press(view.getByTestId("shell-action-retry"));
      expect(view.queryByTestId("shell-action-review-diagnostics")).toBeNull();
    } finally {
      await db.closeAsync();
    }
  });
});

function emptyInbox(): intakeModule.NativeIntakePort {
  return {
    available: async () => true,
    list: async () => [],
    read: jest.fn(),
    complete: jest.fn(),
    listen: () => () => undefined,
  };
}

describe("server selection", () => {
  beforeEach(async () => {
    await appDb.execAsync(
      "INSERT INTO instances VALUES ('https://other.example','other.example',1,1)",
    );
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue(emptyInbox());
  });

  it("confirms the exact server, keeps it listed on failure and falls back on retry", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const origin = "https://other.example";
    await appDb.runAsync(SELECT_INSTANCE, [origin]);
    const alert = jest.spyOn(Alert, "alert");
    const mountedDuringClear: boolean[] = [];
    const clear = jest.spyOn(websiteData, "clearWebsiteData").mockImplementation(async () => {
      mountedDuringClear.push(!!view.queryByTestId("product-webview"));
      if (mountedDuringClear.length === 1) throw new Error("Site deletion unavailable");
    });
    const deleteArchives = jest
      .spyOn(instancesModule, "deleteInstanceArchives")
      .mockResolvedValue(undefined);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    expect(view.queryByText("Clear all website data")).toBeNull();
    await fireEvent.press(view.getByText("Remove server"));
    expect(alert).toHaveBeenCalledWith(
      origin,
      expect.stringContaining("sign-in cookies"),
      expect.any(Array),
    );
    expect(clear).not.toHaveBeenCalled();
    expect(deleteArchives).not.toHaveBeenCalled();
    const confirm = async () =>
      act(async () => {
        alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.();
      });
    await confirm();
    expect(view.getByText(/Your server list is unchanged/)).toBeTruthy();
    expect(view.getByText(origin)).toBeTruthy();
    expect(view.getByTestId("product-webview")).toBeTruthy();
    expect(await appDb.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin });
    expect(deleteArchives).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText("Remove server"));
    await confirm();
    expect(clear).toHaveBeenCalledWith(origin);
    expect(mountedDuringClear).toEqual([false, false]);
    expect(deleteArchives).toHaveBeenCalledWith(origin, expect.any(Object));
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    await fireEvent.press(view.getByTestId("open-servers"));
    expect(view.queryByText("Remove server")).toBeNull();
    expect(view.queryByText(origin)).toBeNull();
  });

  it("keeps the active map mounted while removing an unrelated Android site", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    const alert = jest.spyOn(Alert, "alert");
    const clear = jest.spyOn(websiteData, "clearWebsiteData").mockResolvedValue(undefined);
    jest.spyOn(instancesModule, "deleteInstanceArchives").mockResolvedValue(undefined);
    const view = await renderApp();
    const page = view.getByTestId("product-webview");
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("Remove server"));
    await act(async () => {
      alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.();
    });
    expect(clear).toHaveBeenCalledWith("https://other.example");
    expect(view.getByTestId("product-webview")).toBe(page);
    expect(await instancesModule.listInstances(appDb)).toEqual([
      expect.objectContaining({ origin: RELEASE_MANIFEST.webOrigin }),
    ]);
  });

  it.each(["android", "ios"] as const)(
    "warns before removing a sibling on %s and keeps the selected map mounted",
    async (platform) => {
      jest.replaceProperty(Platform, "OS", platform);
      const active = "https://other.example";
      const sibling = "https://maps.other.example:8443";
      await appDb.runAsync(SELECT_INSTANCE, [active]);
      await appDb.runAsync("INSERT INTO instances VALUES (?,?,2,2)", [
        sibling,
        "maps.other.example",
      ]);
      const alert = jest.spyOn(Alert, "alert");
      const clear = jest.spyOn(websiteData, "clearWebsiteData").mockResolvedValue(undefined);
      const deleteArchives = jest
        .spyOn(instancesModule, "deleteInstanceArchives")
        .mockResolvedValue(undefined);
      const view = await renderApp();
      const page = view.getByTestId("product-webview");
      await fireEvent.press(view.getByTestId("open-servers"));
      await fireEvent.press(view.getByLabelText("Remove server maps.other.example"));
      expect(alert).toHaveBeenCalledWith(
        sibling,
        expect.stringContaining(
          "sign you out of other servers under the same domain and erase their website data",
        ),
        expect.any(Array),
      );
      expect(clear).not.toHaveBeenCalled();
      await act(async () => {
        alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.();
      });
      expect(clear).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledWith(sibling);
      expect(deleteArchives).toHaveBeenCalledWith(sibling, expect.any(Object));
      expect(view.getByTestId("product-webview")).toBe(page);
      expect(await appDb.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin: active });
      expect((await instancesModule.listInstances(appDb)).map((row) => row.origin).sort()).toEqual(
        [RELEASE_MANIFEST.webOrigin, active].sort(),
      );
    },
  );

  it("keeps the selection if a share arrives during website removal", async () => {
    const origin = "https://other.example";
    await appDb.runAsync(SELECT_INSTANCE, [origin]);
    const inbox = emptyInbox();
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue(inbox);
    const alert = jest.spyOn(Alert, "alert");
    const deleteArchives = jest
      .spyOn(instancesModule, "deleteInstanceArchives")
      .mockResolvedValue(undefined);
    jest.spyOn(websiteData, "clearWebsiteData").mockImplementation(async () => {
      inbox.list = async () => [
        {
          id: "f386e706-b728-40a3-9554-881d0ff0958a",
          kind: "text",
          name: "Shared trip",
          createdAtMs: 1,
          byteLength: 500,
        },
      ];
    });
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("Remove server"));
    await act(async () =>
      alert.mock.calls
        .at(-1)?.[2]
        ?.find((button) => button.style === "destructive")
        ?.onPress?.(),
    );
    expect(view.getByText(/Your server list is unchanged/)).toBeTruthy();
    expect(await appDb.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin });
    expect(inbox.complete).not.toHaveBeenCalled();
    expect(deleteArchives).not.toHaveBeenCalled();
  });

  it("refuses removal if the selected server owns a trip", async () => {
    const origin = "https://other.example";
    await appDb.runAsync(SELECT_INSTANCE, [origin]);
    const alert = jest.spyOn(Alert, "alert");
    const clear = jest.spyOn(websiteData, "clearWebsiteData").mockResolvedValue(undefined);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("Remove server"));
    const { repository } = await getTripCore(origin);
    await repository.createPreparing(groundSessionFixture({ status: "active" }));
    await act(async () => {
      alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.();
    });
    expect(view.getByText(/End your trip before removing/)).toBeTruthy();
    expect(clear).not.toHaveBeenCalled();
    expect(mockNavigation.coordinator.stopNatively).not.toHaveBeenCalled();
  });

  it("clears all website data in debug without deleting saved servers or native archives", async () => {
    mockManifest = { ...RELEASE_MANIFEST, release: false };
    const alert = jest.spyOn(Alert, "alert");
    const clear = jest.spyOn(websiteData, "clearWebsiteData").mockResolvedValue(undefined);
    const deleteArchives = jest
      .spyOn(instancesModule, "deleteInstanceArchives")
      .mockResolvedValue(undefined);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("Clear all website data"));
    await act(async () => {
      alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.();
    });
    expect(clear).toHaveBeenCalledWith(null);
    expect(deleteArchives).not.toHaveBeenCalled();
    expect(view.getByTestId("product-webview")).toBeTruthy();
    expect(await appDb.getAllAsync("SELECT origin FROM instances")).toHaveLength(2);
  });

  it("opens the trip owner and repairs stale selection before rendering the phone map", async () => {
    const { repository, executor } = await getTripCore(RELEASE_MANIFEST.webOrigin);
    const trip = groundSessionFixture({ status: "active" });
    await repository.createPreparing(trip);
    const stale = executor.run(() => appDb.runAsync(SELECT_INSTANCE, ["https://other.example"]));
    await renderApp();
    await stale;
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    expect(await appDb.getFirstAsync(CURRENT_INSTANCE)).toEqual({
      origin: RELEASE_MANIFEST.webOrigin,
    });
    expect(mockCreateForegroundNavigation).toHaveBeenCalledWith(
      expect.objectContaining({ webOrigin: RELEASE_MANIFEST.webOrigin }),
    );
  });

  it("refuses to switch while a postponed GPX file remains in the inbox", async () => {
    const inbox = emptyInbox();
    inbox.list = async () => [
      {
        id: "f386e706-b728-40a3-9554-881d0ff0958a",
        kind: "file",
        format: "gpx",
        name: "trip.gpx",
        createdAtMs: Date.now(),
        byteLength: 500,
      },
    ];
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue(inbox);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("https://other.example"));
    expect(view.getByText(/Open or discard pending shares/)).toBeTruthy();
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    expect(inbox.complete).not.toHaveBeenCalled();
    inbox.list = async () => [];
    await fireEvent.press(view.getByText("https://other.example"));
    expect(mockWebViewProps.source).toEqual({ uri: "https://other.example/" });
  });

  it("does not switch if the inbox cannot be checked", async () => {
    const inbox = emptyInbox();
    inbox.list = jest.fn().mockRejectedValue(new Error("locked"));
    jest.spyOn(intakeModule, "createNativeIntakePort").mockReturnValue(inbox);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("https://other.example"));
    expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    expect(view.getByText(/Could not check pending shares/)).toBeTruthy();
  });

  it.each(["confirm", "replacement", "alarm failure", "location failure"] as const)(
    "asks before ending guidance and binds consent to that trip (%s)",
    async (choice) => {
      const { repository } = await getTripCore(RELEASE_MANIFEST.webOrigin);
      const now = Date.now();
      const trip = {
        ...transitSessionFixture(),
        status: "active" as const,
        startedAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + 3600000,
      };
      await repository.createPreparing(trip);
      let running = true;
      let armed = true;
      let failing = true;
      const driver = createLocationDriver();
      jest.spyOn(driver, "isRunning").mockImplementation(async () => running);
      const stop = jest.spyOn(driver, "stop").mockImplementation(async () => {
        if (failing && choice === "location failure") throw new Error("busy");
        running = false;
      });
      const alertId = notificationIdFor(trip.sessionId, "alight", "leg-1");
      jest
        .spyOn(ExpoNotificationScheduler.prototype, "pending")
        .mockImplementation(async () => (armed ? [{ alertId, title: "", body: "" }] : []));
      const cancel = jest
        .spyOn(ExpoNotificationScheduler.prototype, "cancel")
        .mockImplementation(async () => {
          if (failing && choice === "alarm failure") throw new Error("busy");
          armed = false;
        });
      const { createForegroundNavigation } = jest.requireActual<
        typeof import("./navigation/createForegroundNavigation")
      >("./navigation/createForegroundNavigation");
      mockCreateForegroundNavigation.mockImplementationOnce(async (options) => {
        const composed = await createForegroundNavigation(options);
        return { ...composed, recovery: mockRecoveryController };
      });
      const view = await renderApp();
      await fireEvent.press(view.getByTestId("open-servers"));
      const choose = () => fireEvent.press(view.getByText("https://other.example"));
      await choose();
      expect(view.getByText("End your trip and switch servers?")).toBeTruthy();
      await fireEvent.press(view.getByText("Cancel"));
      expect(stop).not.toHaveBeenCalled();
      expect((await repository.loadActive(now))?.sessionId).toBe(trip.sessionId);
      await choose();
      if (choice === "replacement") {
        await repository.terminate(trip.sessionId, "stopped", now);
        await repository.createPreparing({ ...trip, sessionId: "next-trip" });
      }
      await fireEvent.press(view.getByText("End trip and switch"));
      if (choice === "replacement") {
        expect(stop).not.toHaveBeenCalled();
        expect((await repository.loadActive(now))?.sessionId).toBe("next-trip");
        expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
      } else {
        expect(stop).toHaveBeenCalledTimes(1);
        expect(cancel).toHaveBeenCalledTimes(choice === "alarm failure" ? 2 : 1);
        expect(await repository.loadActive(now)).toBeNull();
        if (choice !== "confirm") {
          expect(view.getByText(/Could not confirm that location tracking/)).toBeTruthy();
          expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
          expect(armed || running).toBe(true);
          failing = false;
          await choose();
        }
        expect(armed || running).toBe(false);
        expect(mockWebViewProps.source).toEqual({ uri: "https://other.example/" });
      }
    },
  );

  it("treats the page as covered while the list of servers is open", async () => {
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const view = await renderApp();
    const { isPageCovered } = mockCreateForegroundNavigation.mock.calls[0]?.[0] as {
      isPageCovered(): boolean;
    };
    expect(isPageCovered()).toBe(false);
    mockNavigation.reviewForegroundWork.mockClear();
    await fireEvent.press(view.getByTestId("open-servers"));
    expect(isPageCovered()).toBe(true);
    expect(mockNavigation.reviewForegroundWork).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByRole("button", { name: "Close" }));
    expect(isPageCovered()).toBe(false);
    expect(mockNavigation.reviewForegroundWork).toHaveBeenCalledTimes(2);
  });

  it("switches at once from a trip that was only prepared, which then cannot start", async () => {
    const { repository } = await getTripCore(RELEASE_MANIFEST.webOrigin);
    const now = Date.now();
    await repository.createPreparing(
      groundSessionFixture({ startedAtMs: now, updatedAtMs: now, expiresAtMs: now + 3600000 }),
    );
    const { createForegroundNavigation } = jest.requireActual<
      typeof import("./navigation/createForegroundNavigation")
    >("./navigation/createForegroundNavigation");
    let coordinator: import("@openmapx/navigation-session").NavigationCoordinator | undefined;
    mockCreateForegroundNavigation.mockImplementationOnce(async (options) => {
      const composed = await createForegroundNavigation(options);
      coordinator = composed.coordinator;
      return { ...composed, recovery: mockRecoveryController };
    });
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    await fireEvent.press(view.getByText("https://other.example"));
    expect(mockWebViewProps.source).toEqual({ uri: "https://other.example/" });
    const late = await coordinator?.dispatch({
      type: "session.start",
      payload: {},
      sessionId: "session-1",
    });
    expect(late).toEqual({ type: "native.error", payload: { code: "no-session" } });
  });

  it("neither switches nor removes behind a start whose question nobody can see", async () => {
    await appDb.runAsync(SELECT_INSTANCE, ["https://other.example"]);
    const alert = jest.spyOn(Alert, "alert");
    mockCreateForegroundNavigation.mockResolvedValue(mockNavigation);
    const view = await renderApp();
    await fireEvent.press(view.getByTestId("open-servers"));
    // The start holds the queue until its question is answered.
    let answer = () => {};
    const start = navigationExecutor.run(() => new Promise<void>((resolve) => (answer = resolve)));
    mockNavigation.isAskingToStart.mockReturnValue(true);
    try {
      await fireEvent.press(view.getByText("https://openmapx.com"));
      expect(view.getByText("End your trip before switching servers.")).toBeTruthy();
      await fireEvent.press(view.getByText("Remove server"));
      await act(async () => alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.());
      expect(view.getByText(/End your trip before removing/)).toBeTruthy();
      expect(view.getByText("Close")).toBeTruthy();
    } finally {
      mockNavigation.isAskingToStart.mockReturnValue(false);
      answer();
      await start;
    }
  });

  it.each(["active", "queued"] as const)(
    "refuses a switch when a phone or car start is %s",
    async (phase) => {
      const { executor, repository } = await getTripCore(RELEASE_MANIFEST.webOrigin);
      const now = Date.now();
      const session = groundSessionFixture({
        status: "active",
        startedAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + 3600000,
      });
      const start = () => repository.createPreparing(session);
      if (phase === "active") await start();
      const view = await renderApp();
      await fireEvent.press(view.getByTestId("open-servers"));
      const pending = phase === "queued" ? executor.run(start) : undefined;
      await fireEvent.press(view.getByText("https://other.example"));
      await pending;
      expect((await repository.loadActive(now))?.status).toBe("active");
      expect(view.getByText("End your trip before switching servers.")).toBeTruthy();
      expect(mockWebViewProps.source).toEqual({ uri: "https://openmapx.com/" });
    },
  );

  it("never contacts the default server when the saved choice cannot be read", async () => {
    jest.spyOn(storage, "getDatabase").mockRejectedValueOnce(new Error("locked"));
    const view = await renderApp();
    expect(view.queryByTestId("product-webview")).toBeNull();
    await fireEvent.press(view.getByText("Try again"));
    expect(view.getByTestId("product-webview")).toBeTruthy();
  });
});
