import { savedFileName, type WebToNativeMessage } from "@openmapx/core/navigation";
import { requireOptionalNativeModule } from "expo";
import { type BridgePort, type BridgeReply, replyTo, sendReply } from "../bridge/bridgePort";

/** Each call answers with one word, never with a path or a system message. */
export interface NativeFileSave {
  appendAsync(offset: number, data: string): Promise<string>;
  /** Settles once the user has answered the system's dialog. */
  saveAsync(name: string, byteLength: number): Promise<string>;
  discardAsync(): Promise<unknown>;
}

/** Null where the page can save files itself, as on iOS, and in a build without the module. */
export function nativeFileSave(): NativeFileSave | null {
  try {
    return requireOptionalNativeModule<NativeFileSave>("OpenMapXFileSave");
  } catch {
    return null;
  }
}

interface Dependencies {
  native: NativeFileSave | null;
  isAppActive(): boolean;
  isCurrent(nonce: string, generation?: number): boolean;
  send: BridgePort["send"];
}

/** A page that sends nothing for so long has given up on its file. */
const IDLE_MS = 60_000;

/** Answers `export.*`: collects a file of the page and has the system ask where to save it. */
export class FileSaveController {
  private idle: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: Dependencies) {}

  available(): boolean {
    return this.deps.native !== null;
  }

  async dispatch(message: WebToNativeMessage): Promise<void> {
    const target = replyTo(message);
    // The document that sent it is gone. The next one may be handing over a file.
    if (!this.deps.isCurrent(target.channelNonce, target.channelGeneration)) return;
    sendReply(this.deps.send, await this.answer(message), message);
  }

  /** Drops a file that is being handed over. An open dialog keeps its file. */
  discard(): void {
    clearTimeout(this.idle);
    void this.deps.native?.discardAsync().catch(() => undefined);
  }

  private async answer(message: WebToNativeMessage): Promise<BridgeReply> {
    const { native } = this.deps;
    if (!native) return refusal("unsupported-capability");
    if (message.type === "export.append") {
      const { offset, data } = message.payload;
      const result = await this.append(native, offset, data);
      return result === "appended" ? { type: "export.appended", payload: {} } : refusal(result);
    }
    if (message.type !== "export.save") return refusal("failed");
    const result = await this.save(native, message.payload.name, message.payload.byteLength);
    return result === "saved" || result === "cancelled"
      ? { type: "export.saved", payload: { status: result } }
      : refusal(result);
  }

  /** The module drops the file if it refuses a part of it. */
  private append(native: NativeFileSave, offset: number, data: string): Promise<string> {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.discard(), IDLE_MS);
    return settled(native.appendAsync(offset, data));
  }

  /** The module takes the file over, or drops it when it cannot save it. */
  private async save(native: NativeFileSave, name: string, byteLength: number): Promise<string> {
    // Android opens no dialog for an app in the background and does not say so.
    if (!this.deps.isAppActive()) {
      this.discard();
      return "inactive";
    }
    clearTimeout(this.idle);
    return settled(native.saveAsync(savedFileName(name), byteLength));
  }
}

/** Whatever the module throws may name the file. The page learns only that it failed. */
const settled = (result: Promise<string>): Promise<string> => result.catch(() => "failed");

const refusal = (code: string): BridgeReply => ({ type: "native.error", payload: { code } });
