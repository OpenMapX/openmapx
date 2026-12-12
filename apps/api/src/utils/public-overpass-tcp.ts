import { once } from "node:events";
import { createConnection } from "node:net";
import { resolvePublicConnectionAddresses } from "@openmapx/core/http/safe-download";
import { assertPublicOverpassAllowed } from "@openmapx/core/utils/platform-endpoints";

/** Keep SMTP's implicit DNS lookup and address retries inside the live policy. */
export async function connectPublicOverpassTcp(host: string, port: number, timeoutMs: number) {
  const destination = `http://${host}`;
  assertPublicOverpassAllowed(destination);
  const signal = AbortSignal.timeout(timeoutMs);
  const addresses = await resolvePublicConnectionAddresses(new URL(destination), signal);
  let failure: unknown = new Error("No validated addresses");
  for (const { address } of addresses) {
    signal.throwIfAborted();
    assertPublicOverpassAllowed(destination);
    const socket = createConnection({ host: address, port });
    try {
      await once(socket, "connect", { signal });
      return socket;
    } catch (error) {
      socket.destroy();
      failure = error;
    }
  }
  throw failure;
}
