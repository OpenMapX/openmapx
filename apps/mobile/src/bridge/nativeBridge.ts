import {
  MAX_MESSAGE_BYTES,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
  type NativeToWebMessage,
  type NativeToWebPayload,
  type NativeToWebType,
  nativeToWebSchema,
  negotiateMobileProtocol,
  type ParseErrorCode,
  parseMobileBridgeMessage,
  WEB_TO_NATIVE_TYPES,
  type WebToNativeMessage,
} from "@openmapx/core/navigation";
import { classifyNavigation } from "../shell/originPolicy";
import { type ChannelRegistry, replyTo } from "./channel";
import { buildOutboundScript } from "./outboundScript";

/**
 * The only inbound path from the web document.
 *
 * Every message runs the same gauntlet in the same order — origin, channel,
 * bounds, schema, dedupe, protocol, state — and any failure produces a stable
 * code and no side effect at all. Nothing here interprets a command; that is the
 * coordinator's job, reached only after a message has survived the whole list.
 */

const WEB_TO_NATIVE = new Set<string>(WEB_TO_NATIVE_TYPES);

// Resume and End stay native even when the offline renderer is unavailable.
function canReadOffline(message: WebToNativeMessage): boolean {
  switch (message.type) {
    case "web.hello":
    case "snapshot.request":
    case "archive.list":
    case "archive.get":
    case "archive.verify":
    case "archive.glyph-read":
      return true;
    case "archive.stat":
    case "archive.read":
      return message.payload.stage === "ready";
    default:
      return false;
  }
}

export type BridgeRejectionCode =
  | ParseErrorCode
  | "wrong-origin"
  | "no-channel"
  | "not-a-command"
  | "duplicate-message"
  | "handshake-required"
  | "protocol-mismatch"
  | "unsupported-capability";

export type ReceiveOutcome =
  | { status: "handled"; type: WebToNativeMessage["type"] }
  | { status: "rejected"; code: BridgeRejectionCode }
  | { status: "failed"; code: "internal-error"; type: WebToNativeMessage["type"] };

export type SendOutcome = "sent" | "queued" | "dropped" | "invalid";

/** Outbound messages held while the page is loading or not yet handshaken. */
export const MAX_QUEUED_OUTBOUND = 256;

export interface ShellDescription {
  shellVersion: string;
  shellBuild: string;
  platform: "ios" | "android";
  capabilities: {
    groundNavigation: boolean;
    transitNavigation: boolean;
    transitActions?: boolean;
    backgroundLocation: boolean;
    localNotifications: boolean;
    speech: boolean;
    nativeIntake?: boolean;
    nativeArchiveStore?: boolean;
    carDestinations?: boolean;
  };
  permission: "not-determined" | "foreground" | "background" | "denied" | "limited";
  locationDriver: "expo" | "native";
  activeSession: { sessionId: string; revision: number; kind: "ground" | "transit" } | null;
}

export interface NativeBridgeDeps {
  /** The selected origin for hosted documents. */
  webOrigin: string;
  registry: ChannelRegistry;
  now: () => number;
  /** Unique per message; the page uses it to correlate a reply to a command. */
  nextMessageId: () => string;
  /** Runs a script inside the page. */
  inject: (script: string) => void;
  /** Handles a fully validated command. */
  dispatch: (message: WebToNativeMessage) => Promise<void>;
  /** Current shell state for the handshake reply. */
  describeShell: () => Promise<ShellDescription> | ShellDescription;
  /** Told about a message that failed its schema and was not sent. */
  reportInvalid?: (type: NativeToWebMessage["type"]) => void;
}

interface OutboundDraft {
  type: NativeToWebMessage["type"];
  payload: unknown;
  sessionId?: string;
  revision?: number;
  channelNonce?: string;
  channelGeneration?: number;
}

interface SendOptions {
  sessionId?: string;
  revision?: number;
  forMessageId?: string;
  /**
   * Use replyTo(command) for the nonce and native generation of the document
   * that asked. Only events initiated by native may target the current page.
   */
  channelNonce?: string;
  channelGeneration?: number;
}

export class NativeBridge {
  private queue: OutboundDraft[] = [];

  constructor(private readonly deps: NativeBridgeDeps) {}

  /* ------------------------------------------------------------- inbound --- */

  async receive(event: { url?: string; data?: string }): Promise<ReceiveOutcome> {
    const { registry, webOrigin, now } = this.deps;

    // The reporting URL is a necessary check, not a sufficient one: a subframe's
    // message can be reported under the main document's URL. It is the channel
    // nonce that establishes *which document* is speaking.
    const channel = registry.current();
    // Android WebMessageListener reports the opaque origin as "null".
    // Only the native-mounted inline document may use that transport.
    const fromProductDocument = channel?.bundled
      ? event.url === "about:blank" || event.url === "null"
      : typeof event.url === "string" &&
        classifyNavigation(event.url, { webOrigin }) === "allow-in-webview";
    if (!fromProductDocument) return { status: "rejected", code: "wrong-origin" };

    if (!channel) return { status: "rejected", code: "no-channel" };

    const parsed = parseMobileBridgeMessage(event.data ?? "", {
      expectedNonce: channel.nonce,
      nowMs: now(),
    });
    if (!parsed.ok) return { status: "rejected", code: parsed.error.code };

    // A native-to-web type arriving inbound is not a command, whatever its
    // shape: the page must not be able to forge an event it was meant to receive.
    if (!WEB_TO_NATIVE.has(parsed.message.type)) {
      return { status: "rejected", code: "not-a-command" };
    }
    if (!registry.rememberMessage(channel.nonce, parsed.message.messageId)) {
      return { status: "rejected", code: "duplicate-message" };
    }

    const message = parsed.message as WebToNativeMessage;
    if (channel.bundled && !canReadOffline(message)) {
      return { status: "rejected", code: "unsupported-capability" };
    }
    if (message.type === "web.hello") registry.beginHandshake();
    const command = { ...message, channelGeneration: registry.currentGeneration() };
    if (command.type === "web.hello") {
      try {
        if (!(await this.handleHello(command))) {
          return { status: "rejected", code: "wrong-channel" };
        }
      } catch {
        return this.containDependencyFailure(command, true);
      }
      return { status: "handled", type: command.type };
    }

    const handshake = registry.handshake();
    if (!handshake) return { status: "rejected", code: "handshake-required" };
    if (command.protocolVersion !== handshake.protocolVersion) {
      return { status: "rejected", code: "protocol-mismatch" };
    }

    try {
      await this.deps.dispatch(command);
    } catch {
      return this.containDependencyFailure(command, false);
    }
    return { status: "handled", type: command.type };
  }

  private containDependencyFailure(
    command: WebToNativeMessage,
    immediate: boolean,
  ): Extract<ReceiveOutcome, { status: "failed" }> {
    try {
      this.emit(
        {
          type: "native.error",
          payload: { code: "internal-error" },
          ...replyTo(command),
        },
        immediate ? { immediate: true, protocolVersion: command.protocolVersion } : {},
        command.messageId,
      );
    } catch {
      // Injection is a final platform boundary and can itself fail while a
      // document is being replaced. The stable local outcome still prevents a
      // rejected promise from escaping into React Native's global handler.
    }
    return { status: "failed", code: "internal-error", type: command.type };
  }

  /**
   * Negotiates the version and answers with `native.hello`.
   *
   * When the ranges do not overlap the shell still answers — with a null
   * selection — so the page knows which side needs an update and keeps
   * browser navigation disabled.
   */
  private async handleHello(
    command: Extract<WebToNativeMessage, { type: "web.hello" }> & { channelGeneration: number },
  ): Promise<boolean> {
    const { registry } = this.deps;
    const channel = registry.current();
    if (!channel) return false;

    const selected = negotiateMobileProtocol(
      { min: command.payload.minProtocolVersion, max: command.payload.maxProtocolVersion },
      { min: MOBILE_PROTOCOL_MIN, max: MOBILE_PROTOCOL_MAX },
    );
    const shell = await this.deps.describeShell();
    if (!registry.isCurrent(channel.nonce, command.channelGeneration)) return false;
    if (selected !== null) {
      registry.completeHandshake(channel.nonce, {
        webBuildId: command.payload.webBuildId,
        protocolVersion: selected,
      });
    }
    // Keep refusals at the v3 baseline. Never spread new shell fields,
    // optional capabilities or an active session into an incompatible page.
    const description =
      selected === null
        ? {
            shellVersion: shell.shellVersion,
            shellBuild: shell.shellBuild,
            platform: shell.platform,
            permission: shell.permission,
            locationDriver: shell.locationDriver,
            activeSession: null,
            capabilities: {
              groundNavigation: false,
              transitNavigation: false,
              backgroundLocation: false,
              localNotifications: false,
              speech: false,
            },
          }
        : shell;
    this.emit(
      {
        type: "native.hello",
        payload: {
          ...description,
          selectedProtocolVersion: selected,
          minProtocolVersion: MOBILE_PROTOCOL_MIN,
          maxProtocolVersion: MOBILE_PROTOCOL_MAX,
        },
        channelNonce: channel.nonce,
      },
      // The handshake reply is the one message that must go out before a
      // handshake exists — including when negotiation failed.
      { immediate: true, protocolVersion: selected ?? MOBILE_PROTOCOL_MAX },
      command.messageId,
    );
    if (selected !== null) this.flush();
    return true;
  }

  /* ------------------------------------------------------------ outbound --- */

  /** Sends a native-to-web message, queueing it until the page can receive it. */
  send<T extends NativeToWebType>(
    type: T,
    payload: NativeToWebPayload<T>,
    options: SendOptions = {},
  ): SendOutcome {
    const { forMessageId, ...stamp } = options;
    return this.emit({ type, payload, ...stamp }, {}, forMessageId);
  }

  private emit(
    draft: OutboundDraft,
    options: { immediate?: boolean; protocolVersion?: number },
    forMessageId?: string,
  ): SendOutcome {
    const { registry } = this.deps;
    const channel = registry.current();
    if (!channel) return "dropped";
    if (
      channel.bundled &&
      !draft.type.startsWith("archive.") &&
      draft.type !== "native.hello" &&
      draft.type !== "native.error" &&
      draft.type !== "snapshot.update" &&
      draft.type !== "session.stopped"
    )
      return "dropped";
    if (
      draft.channelNonce !== undefined &&
      !registry.isCurrent(draft.channelNonce, draft.channelGeneration)
    )
      return "dropped";

    const handshake = registry.handshake();
    const protocolVersion =
      options.protocolVersion ?? handshake?.protocolVersion ?? MOBILE_PROTOCOL_MAX;
    const correlatedPayload =
      forMessageId &&
      draft.payload !== null &&
      typeof draft.payload === "object" &&
      !Array.isArray(draft.payload)
        ? { ...(draft.payload as Record<string, unknown>), forMessageId }
        : draft.payload;
    const candidate = {
      // Before negotiation the envelope carries this build's highest version;
      // nothing is delivered in that state except the handshake reply itself.
      protocolVersion,
      type: draft.type,
      messageId: this.deps.nextMessageId(),
      channelNonce: channel.nonce,
      ...(draft.sessionId === undefined ? {} : { sessionId: draft.sessionId }),
      ...(draft.revision === undefined ? {} : { revision: draft.revision }),
      sentAtMs: this.deps.now(),
      payload: correlatedPayload,
    };

    // Validated before encoding, so a malformed native payload is a local error
    // rather than something the page has to defend against.
    const validated = nativeToWebSchema.safeParse(candidate);
    if (!validated.success) {
      this.deps.reportInvalid?.(draft.type);
      return "invalid";
    }

    if (draft.type === "voice.event" && !handshake) return "dropped";
    if (!options.immediate && !handshake)
      return this.enqueue({
        type: validated.data.type,
        payload: validated.data.payload,
        ...(draft.sessionId === undefined ? {} : { sessionId: draft.sessionId }),
        ...(draft.revision === undefined ? {} : { revision: draft.revision }),
        ...(draft.channelNonce === undefined ? {} : { channelNonce: draft.channelNonce }),
        ...(draft.channelGeneration === undefined
          ? {}
          : { channelGeneration: draft.channelGeneration }),
      });

    const script = buildOutboundScript(validated.data, MAX_MESSAGE_BYTES);
    if (script === null) {
      this.deps.reportInvalid?.(draft.type);
      return "invalid";
    }
    this.deps.inject(script);
    return "sent";
  }

  /**
   * Holds a message for a page that cannot receive it yet.
   *
   * A superseded snapshot is replaced rather than queued behind its successor:
   * delivering a stale position after a reload would show the user where they
   * used to be, which is worse than showing nothing for one more tick. Under
   * pressure the same rule decides what gets dropped — snapshots first, and a
   * queue of nothing but critical messages refuses new work rather than
   * discarding any of it.
   */
  private enqueue(message: OutboundDraft): SendOutcome {
    if (message.type === "snapshot.update") {
      this.queue = this.queue.filter((entry) => entry.type !== "snapshot.update");
    }
    if (this.queue.length >= MAX_QUEUED_OUTBOUND) {
      const droppable = this.queue.findIndex((entry) => entry.type === "snapshot.update");
      if (droppable === -1) return "dropped";
      this.queue.splice(droppable, 1);
    }
    this.queue.push(message);
    return "queued";
  }

  /** Delivers everything held while the page was not ready. */
  flush(): number {
    const handshake = this.deps.registry.handshake();
    if (!handshake) return 0;
    const pending = this.queue;
    this.queue = [];
    let sent = 0;
    for (const draft of pending) {
      if (this.emit(draft, { protocolVersion: handshake.protocolVersion }) === "sent") sent++;
    }
    return sent;
  }

  /** Drops queued output, e.g. when the document that would receive it is gone. */
  discardQueue(): void {
    this.queue = [];
  }

  get queuedCount(): number {
    return this.queue.length;
  }
}
