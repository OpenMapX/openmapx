import { navigationConfig } from "../instances/instances";
import {
  createInvisibleNavigation,
  type ForegroundDevice,
  type ForegroundNavigation,
} from "../navigation/createForegroundNavigation";
import {
  foregroundCoordinator,
  onForegroundCoordinatorChanged,
} from "../navigation/foregroundCoordinator";
import type { NavigationCoordinator } from "../navigation/NavigationCoordinator";
import { deviceMobileLocale } from "../shell/shellCopy";

/**
 * The coordinator as it exists inside the background task.
 *
 * The operating system can launch this process straight into a location
 * callback with no user interface at all, so nothing here may reach React, the
 * WebView, a store or a hook; none of them exist in that case. The composition
 * is the one every runtime uses (`createInvisibleNavigation`), over the same
 * device ports, so an off-route driver gets a reroute and Android's background
 * restrictions apply exactly as they do with the app open. Nothing is sent to a
 * page; the next page to load reads the committed session.
 *
 * It is the same coordinator class and the same database, which is what makes
 * a session started in the foreground and advanced in the background one
 * session rather than two. The task reuses the composition until the trip owner changes
 * or the visible app takes over for that server.
 */

let owner: string | undefined;
let headless: Promise<ForegroundNavigation> | null = null;
let stopWatchingForeground: () => void = () => {};

export interface HeadlessOverrides {
  config?: { webOrigin: string; apiOrigin: string };
  /** Replaces device services, as for the visible app's composition. */
  device?: Partial<ForegroundDevice>;
}

export async function getHeadlessCoordinator(
  overrides: HeadlessOverrides = {},
): Promise<NavigationCoordinator> {
  const config = overrides.config ?? (await navigationConfig());
  if (headless && owner !== config.webOrigin) releaseHeadlessComposition();
  if (!headless) {
    owner = config.webOrigin;
    const composing = createInvisibleNavigation({
      webOrigin: config.webOrigin,
      apiOrigin: config.apiOrigin,
      locale: deviceMobileLocale(),
      ...(overrides.device ? { device: overrides.device } : {}),
    });
    headless = composing;
    composing.catch(() => {
      if (headless === composing) releaseHeadlessComposition();
    });
    stopWatchingForeground = onForegroundCoordinatorChanged(() => {
      if (foregroundCoordinator(config.webOrigin)) releaseHeadlessComposition();
    });
  }
  return headless.then((composed) => composed.coordinator);
}

/**
 * Disposes this process's headless composition. Called when the visible app's
 * composition registers, and by tests standing in for a process that died.
 */
export function releaseHeadlessComposition(): void {
  const released = headless;
  headless = null;
  owner = undefined;
  stopWatchingForeground();
  stopWatchingForeground = () => {};
  void released?.then((composed) => composed.dispose()).catch(() => undefined);
}
