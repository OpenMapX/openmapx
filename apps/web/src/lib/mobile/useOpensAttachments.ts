import { useMobileRuntime } from "./useMobileRuntime";

/**
 * Whether a link can open a file that the server sends as an attachment. The
 * iPhone app would take the file for a new page and wait for it forever. The
 * page learns only from the handshake which app it is in.
 */
export function useOpensAttachments(): boolean {
  const { isInstalledShell, platform } = useMobileRuntime();
  return !isInstalledShell || platform === "android";
}
