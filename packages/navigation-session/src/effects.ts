import type { LocationProfileKind } from "./location/profileKinds";
import type { SessionEffect } from "./sessionStore";

/**
 * Runs committed intents against the outside world.
 *
 * Two properties hold everything together:
 *
 *  - **It cannot write session state.** No repository is reachable from here, so
 *    an effect can never disagree with what was persisted.
 *  - **One failure does not stop the rest.** A muted speech synthesiser must not
 *    prevent the location driver from being stopped, so every effect is
 *    attempted and each failure becomes a redacted diagnostic.
 *
 * Order is fixed rather than incidental: stop the driver before releasing audio,
 * reconcile alerts before publishing, and publish the snapshot last so the page
 * sees the state that every other effect has already acted on.
 */

const ORDER: Record<SessionEffect["kind"], number> = {
  "stop-location": 0,
  "start-location": 1,
  "update-location-profile": 2,
  "cancel-session-alerts": 3,
  "reconcile-alerts": 4,
  "stop-audio": 5,
  speak: 6,
  "request-reroute": 7,
  "request-references": 8,
  "request-hazards": 9,
  "request-route-check": 10,
  "request-transit-refresh": 11,
  "request-share-update": 12,
  "end-share": 13,
  "reconcile-surface": 14,
  "publish-snapshot": 15,
};

export function isEffectKind(value: unknown): value is SessionEffect["kind"] {
  return typeof value === "string" && Object.hasOwn(ORDER, value);
}

export interface LocationDriverPort {
  start(permissionMode: "background" | "foreground-only"): Promise<void>;
  stop(): Promise<void>;
  updateProfile(profile: LocationProfileKind): Promise<void>;
  isRunning(): Promise<boolean>;
}

export interface AudioPort {
  /** `wait` lets a prompt still being spoken finish. A speaker that always queues may ignore it. */
  speak(cueId: string, text: string, locale: "en" | "de", wait: boolean): Promise<void>;
  stop(): Promise<void>;
}

export interface AlertPort {
  reconcile(sessionId: string): Promise<void>;
  cancelSession(sessionId: string): Promise<void>;
}

export interface PublishPort {
  snapshot(immediate: boolean): Promise<void>;
}

export interface RemoteWorkPort {
  reroute(requestId: string): Promise<void>;
  transitRefresh(requestId: string): Promise<void>;
  references(routeId: string): Promise<void>;
  hazards(routeId: string): Promise<void>;
  routeCheck(routeId: string): Promise<void>;
  shareUpdate(): Promise<void>;
  endShare(publishKey: string): Promise<void>;
}

/** What the session reports about itself. Never a position, a place or a spoken text. */
export type DiagnosticType =
  "location.batch" | "engine.timing" | "audio.result" | "network.transition" | "typed.error";

export interface DiagnosticSink {
  record(type: DiagnosticType, fields: Record<string, unknown>): void;
}

export interface EffectPorts {
  reconcileSurface?: () => Promise<void>;
  /** Absent where the page watches the position by itself. */
  driver?: LocationDriverPort;
  audio: AudioPort;
  /** Absent where nothing can remind the rider while the page is closed. */
  alerts?: AlertPort;
  publish: PublishPort;
  remote: RemoteWorkPort;
  diagnostics: DiagnosticSink;
}

export class EffectRunner {
  constructor(private readonly ports: EffectPorts) {}

  /** Executes every effect, in the fixed order, reporting how many failed. */
  async run(effects: readonly SessionEffect[]): Promise<{ failed: number }> {
    const ordered = [...effects].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    let failed = 0;
    for (const effect of ordered) {
      try {
        await this.execute(effect);
      } catch {
        failed += 1;
        // Only the effect kind is recorded. A cue's text, a session's route and
        // the underlying error message all stay out of the local log.
        this.ports.diagnostics.record("typed.error", { scope: "effect", kind: effect.kind });
      }
    }
    return { failed };
  }

  private async execute(effect: SessionEffect): Promise<void> {
    const { driver, audio, alerts, publish, remote } = this.ports;
    switch (effect.kind) {
      case "reconcile-surface":
        return this.ports.reconcileSurface?.();
      case "start-location":
        return driver?.start(effect.permissionMode);
      case "stop-location":
        return driver?.stop();
      case "update-location-profile":
        return driver?.updateProfile(effect.profile);
      case "speak":
        return audio.speak(effect.cueId, effect.text, effect.locale, effect.wait === true);
      case "stop-audio":
        return audio.stop();
      case "reconcile-alerts":
        return alerts?.reconcile(effect.sessionId);
      case "cancel-session-alerts":
        return alerts?.cancelSession(effect.sessionId);
      case "publish-snapshot":
        return publish.snapshot(effect.immediate);
      case "request-reroute":
        return remote.reroute(effect.requestId);
      case "request-transit-refresh":
        return remote.transitRefresh(effect.requestId);
      case "request-references":
        return remote.references(effect.routeId);
      case "request-hazards":
        return remote.hazards(effect.routeId);
      case "request-route-check":
        return remote.routeCheck(effect.routeId);
      case "request-share-update":
        return remote.shareUpdate();
      case "end-share":
        return remote.endShare(effect.publishKey);
    }
  }
}
