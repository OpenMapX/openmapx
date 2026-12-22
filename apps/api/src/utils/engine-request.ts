import { readBoundedResponseText } from "@openmapx/core";
import { engineUrlError } from "./engine-endpoints";
import {
  createIntegrationHttpTransport,
  fetchIntegrationResponse,
} from "./integration-http-transport";

/** Only a previously resolved engine may receive a request. Pin DNS, refuse all redirects
 * and keep the response under the same deadline through body consumption. */
export async function dispatchEngineRequest(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  managed: boolean,
): Promise<Response> {
  const target = new URL(url);
  if (!managed && engineUrlError(url)) throw new Error("Invalid engine endpoint");
  const policy = {
    allowDestination: (candidate: URL) => candidate.href === target.href,
    ...(managed ? { allowPrivateHosts: [target.hostname] } : { engineOrigins: [target.origin] }),
  };
  const transport = createIntegrationHttpTransport(policy);
  try {
    const response = await fetchIntegrationResponse(
      url,
      init,
      init.signal,
      "error",
      policy,
      transport,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status, headers: response.headers });
    }
    const body = await readBoundedResponseText(response, 64 * 1024 * 1024, {
      signal: init.signal,
      label: "Engine response",
    });
    return new Response(body, { status: response.status });
  } finally {
    await transport.dispose();
  }
}
