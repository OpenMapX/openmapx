import {
  ARCHIVE_CHUNK_BYTES,
  MAX_SAVED_FILE_BYTES,
  savedFileName,
} from "@openmapx/core/navigation";
import { type FileSaveProblem, useFileSaveStore } from "@/stores/fileSaveStore";
import { bytesToBase64 } from "./base64";
import { type BridgeClient, NativeCommandError, PREPARE_TIMEOUT_MS } from "./bridgeClient";
import { isInstalledShell } from "./mobileShellEnvironment";

/** The system's dialog may stay open while the user looks for a folder. */
const DIALOG_TIMEOUT_MS = 60 * 60_000;

type ShellFileSave = Pick<BridgeClient, "request">;

let shell: Promise<ShellFileSave | null> = Promise.resolve(null);
let saving = false;

/** Settles with the app's answer to the handshake: null when it cannot save files. */
export function setShellFileSave(client: Promise<ShellFileSave | null>): void {
  shell = client;
}

class NotSaved extends Error {
  constructor(readonly problem: FileSaveProblem | "declined") {
    super(problem);
  }
}

const tell = (problem: FileSaveProblem | null) => useFileSaveStore.setState({ problem });

async function sendToShell(file: Blob, name: string, signal: AbortSignal): Promise<void> {
  const client = await shell;
  if (!client) throw new NotSaved("unsupported");
  for (let offset = 0; offset < file.size; offset += ARCHIVE_CHUNK_BYTES) {
    const frame = await file.slice(offset, offset + ARCHIVE_CHUNK_BYTES).arrayBuffer();
    signal.throwIfAborted();
    await client.request(
      "export.append",
      { offset, data: bytesToBase64(new Uint8Array(frame)), byteLength: frame.byteLength },
      { timeoutMs: PREPARE_TIMEOUT_MS },
    );
  }
  signal.throwIfAborted();
  const reply = await client.request(
    "export.save",
    { name, byteLength: file.size },
    { timeoutMs: DIALOG_TIMEOUT_MS },
  );
  if (reply.type === "export.saved" && reply.payload.status === "cancelled")
    throw new NotSaved("cancelled");
}

/**
 * iOS lets the page share a file. Android's web view does not, so the app saves
 * it there. Nothing may be awaited before `navigator.share`, which needs the
 * user's tap.
 */
async function handOver(file: Blob, name: string, signal: AbortSignal): Promise<void> {
  if (file.size > MAX_SAVED_FILE_BYTES) throw new NotSaved("tooLarge");
  const data = { files: [new File([file], name, { type: file.type })] };
  return navigator.canShare?.(data) ? navigator.share(data) : sendToShell(file, name, signal);
}

/** iOS shares only right after a tap, and Android opens no dialog for an app in the background. */
function needsTap(error: unknown): boolean {
  return error instanceof NativeCommandError
    ? error.code === "inactive"
    : error instanceof DOMException && error.name === "NotAllowedError";
}

function problemOf(error: unknown): FileSaveProblem {
  if (error instanceof NativeCommandError) return error.code === "busy" ? "busy" : "failed";
  if (!(error instanceof DOMException)) return "failed";
  if (error.name === "AbortError") return "cancelled";
  return error.name === "InvalidStateError" ? "busy" : "failed";
}

/**
 * Has the phone's system ask the user where to save a file, one file at a time.
 * Resolves to whether it was saved. The user is told why it was not, unless
 * they declined it or `signal` says that their session has ended.
 */
export async function saveInApp(
  file: Blob,
  filename: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (saving) {
    tell("busy");
    return false;
  }
  saving = true;
  tell(null);
  const name = savedFileName(filename);
  const save = () => handOver(file, name, signal);
  try {
    await save().catch((error: unknown) => {
      if (signal.aborted || !needsTap(error)) throw error;
      return new Promise<void>((resolve, reject) => {
        const answer = (yes: boolean) => (yes ? resolve(save()) : reject(new NotSaved("declined")));
        useFileSaveStore.setState({ question: { name, answer } });
      });
    });
    return true;
  } catch (error) {
    const problem = error instanceof NotSaved ? error.problem : problemOf(error);
    if (!signal.aborted && problem !== "declined") tell(problem);
    return false;
  } finally {
    saving = false;
  }
}

/**
 * Whether to stop loading a file the app is meant to save: the session that
 * asked for it has ended, or it is too large, which the user is then told.
 */
export function stopsLoadingInApp(size: number, signal: AbortSignal): boolean {
  if (!isInstalledShell()) return false;
  if (!signal.aborted && size <= MAX_SAVED_FILE_BYTES) return false;
  if (!signal.aborted) tell("tooLarge");
  return true;
}
