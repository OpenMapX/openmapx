/**
 * Whether this page is running inside the installed OpenMapX shell.
 *
 * Deliberately synchronous and answerable on the very first render. Several
 * decisions depend on it that cannot wait for a handshake: whether to offer
 * browser microphone input and whether the browser navigation engine may start at all.
 *
 * So the descriptor the shell injects before any page script is the authority
 * here, not the handshake. A page that sees the descriptor is in the shell, even
 * if the bridge never answers.
 */

export const CHANNEL_GLOBAL = "__OPENMAPX_MOBILE_CHANNEL__";

export interface ShellDescriptor {
  nonce: string;
}

export interface ShellTransport {
  postMessage(message: string): void;
}

/**
 * Reads the injected descriptor.
 *
 * Anything that is not an object with a non-empty string nonce is treated as
 * absent. A partially-formed descriptor is more likely tampering or a bug than a
 * shell, and neither deserves the trust the real one gets.
 */
export function readShellDescriptor(scope: unknown = globalThis): ShellDescriptor | null {
  const holder = scope as Record<string, unknown> | null | undefined;
  const value = holder?.[CHANNEL_GLOBAL];
  if (!value || typeof value !== "object") return null;
  const nonce = (value as { nonce?: unknown }).nonce;
  if (typeof nonce !== "string" || nonce.length === 0) return null;
  return { nonce };
}

export function readShellTransport(scope: unknown = globalThis): ShellTransport | null {
  const holder = scope as Record<string, unknown> | null | undefined;
  const transport = holder?.ReactNativeWebView as { postMessage?: unknown } | undefined;
  if (!transport || typeof transport.postMessage !== "function") return null;
  return transport as ShellTransport;
}

/**
 * The one question every feature guard asks.
 *
 * True from the first render inside the shell, regardless of whether the bridge
 * has negotiated, failed, or turned out to be incompatible. "We are in the
 * app" and "the app can run navigation" are different questions; conflating
 * them would let the page take a device capability from native while the
 * bridge is still negotiating.
 */
export function isInstalledShell(scope: unknown = globalThis): boolean {
  return readShellDescriptor(scope) !== null;
}

/**
 * Page APIs that host code does not use inside the installed shell.
 *
 * Each of these is a device capability native owns inside the app: a second
 * owner in the page would race it or disagree with it. The flags tell host code
 * and the web SDK's device functions which page APIs to leave alone and reach
 * through the bridge instead; they take nothing away from the page. What the
 * WebView itself denies the page is enforced natively and separately: camera
 * and microphone capture on both platforms, and geolocation on Android only
 * (on iOS WebKit asks the user). Installed extension UI runs as page code,
 * so only the WebView's denials bind it; it learns of these flags through the
 * SDK. None of them depend on the protocol version, so none of them wait for a
 * handshake.
 */
export interface ShellFeatureBoundary {
  /** Browser microphone access; native voice input is a separate capability. */
  microphone: boolean;
  /** The browser's own geolocation watch. */
  browserGeolocationWatch: boolean;
  /** Browser speech synthesis for navigation cues. */
  browserSpeech: boolean;
  /** Web notifications for navigation events. */
  browserNotifications: boolean;
  /** The browser's IndexedDB navigation-session persistence. */
  browserSessionPersistence: boolean;
  /** The browser's wake lock. */
  browserWakeLock: boolean;
}

const BROWSER_BOUNDARY: ShellFeatureBoundary = {
  microphone: true,
  browserGeolocationWatch: true,
  browserSpeech: true,
  browserNotifications: true,
  browserSessionPersistence: true,
  browserWakeLock: true,
};

const SHELL_BOUNDARY: ShellFeatureBoundary = {
  // Native owns voice input. The embedded page never captures microphone audio.
  microphone: false,
  // Native owns the one location stream. A second producer would race it.
  browserGeolocationWatch: false,
  browserSpeech: false,
  browserNotifications: false,
  // Two durable session owners would disagree the first time one crashed.
  browserSessionPersistence: false,
  browserWakeLock: false,
};

export function shellFeatureBoundary(scope: unknown = globalThis): ShellFeatureBoundary {
  return isInstalledShell(scope) ? SHELL_BOUNDARY : BROWSER_BOUNDARY;
}
