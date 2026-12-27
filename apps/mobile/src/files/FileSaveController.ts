import { savedFileName, type WebToNativeMessage } from "@openmapx/core/navigation";
import { requireOptionalNativeModule } from "expo";
import { type BridgePort, type BridgeReply, sendReply } from "../bridge/bridgePort";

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
  send: BridgePort["send"];
}

/** Answers `export.*`: collects a file of the page and has the system ask where to save it. */
export class FileSaveController {
  constructor(private readonly deps: Dependencies) {}

  available(): boolean {
    return this.deps.native !== null;
  }

  async dispatch(message: WebToNativeMessage): Promise<void> {
    sendReply(this.deps.send, await this.answer(message), message);
  }

  /** Drops a file that a page which is gone was handing over. An open dialog keeps its file. */
  discard(): void {
    void this.deps.native?.discardAsync().catch(() => undefined);
  }

  private async answer(message: WebToNativeMessage): Promise<BridgeReply> {
    const { native } = this.deps;
    if (!native) return refusal("unsupported-capability");
    let result = "failed";
    try {
      if (message.type === "export.append") {
        result = await native.appendAsync(message.payload.offset, message.payload.data);
        if (result === "appended") return { type: "export.appended", payload: {} };
      } else if (message.type === "export.save") {
        const { name, byteLength } = message.payload;
        // Android opens no dialog for an app in the background and does not say so.
        result = this.deps.isAppActive()
          ? await native.saveAsync(savedFileName(name), byteLength)
          : "inactive";
        if (result === "saved" || result === "cancelled")
          return { type: "export.saved", payload: { status: result } };
      }
    } catch {
      // Whatever the module threw may name the file. The page learns only that it failed.
      result = "failed";
    }
    if (result === "busy") return refusal("busy");
    this.discard();
    return refusal(result === "inactive" ? "inactive" : "failed");
  }
}

const refusal = (code: string): BridgeReply => ({ type: "native.error", payload: { code } });
