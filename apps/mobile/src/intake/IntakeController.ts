import type {
  NativeToWebPayload,
  NativeToWebType,
  WebToNativeMessage,
} from "@openmapx/core/navigation";
import { replyTo } from "@openmapx/navigation-session";
import { NativeIntakeError, type NativeIntakePort } from "./nativeIntakeModule";

interface Dependencies {
  port: NativeIntakePort;
  isCurrent(nonce: string, generation?: number): boolean;
  send<T extends NativeToWebType>(
    type: T,
    payload: NativeToWebPayload<T>,
    options: ReturnType<typeof replyTo>,
  ): unknown;
  canApply(): Promise<boolean>;
  scheme: string;
}
/**
 * The bridge has already authenticated commands. Every reply names the document
 * that asked, and the bridge drops it once that document is gone; the inbox is
 * only changed while it is still current.
 */
export class IntakeController {
  constructor(private readonly deps: Dependencies) {}
  async dispatch(message: WebToNativeMessage): Promise<void> {
    const target = replyTo(message);
    const current = () => this.deps.isCurrent(target.channelNonce, target.channelGeneration);
    if (!current()) return;
    const reply = <T extends NativeToWebType>(type: T, payload: NativeToWebPayload<T>) => {
      this.deps.send(type, payload, target);
    };
    try {
      switch (message.type) {
        case "intake.list": {
          const items = await this.deps.port.list();
          const canApply = items.length > 0 ? await this.deps.canApply() : false;
          reply("intake.items", { items, canApply, scheme: this.deps.scheme });
          break;
        }
        case "intake.read":
          reply("intake.chunk", {
            ...(await this.deps.port.read(message.payload.id, message.payload.offset)),
          });
          break;
        case "intake.complete":
          if (message.payload.disposition === "opened" && !(await this.deps.canApply())) {
            reply("native.error", { code: "navigation-active" });
            break;
          }
          if (!current()) return;
          await this.deps.port.complete(message.payload.id);
          reply("intake.completed", { id: message.payload.id });
          break;
      }
    } catch (error) {
      reply("native.error", {
        code: error instanceof NativeIntakeError ? error.code : "unavailable",
      });
    }
  }
}
