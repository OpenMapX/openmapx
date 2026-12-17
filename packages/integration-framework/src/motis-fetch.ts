import type { HttpClient } from "./context";
/** Keep SDK serialization while applying the host's bounded HTTP transport. */
export function motisFetch(http: HttpClient, timeoutMs?: number): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const options = {
      headers: Object.fromEntries(request.headers),
      signal: request.signal,
      timeoutMs,
      maxBytes: 8 * 1024 * 1024,
      contentTypes: ["application/json"],
    };
    const result =
      request.method === "GET"
        ? await http.getResponse(request.url, options)
        : request.method === "POST"
          ? await http.postResponse(request.url, await request.json(), options)
          : undefined;
    if (!result) throw new Error("Unsupported MOTIS request method");
    return new Response(result.body === undefined ? null : JSON.stringify(result.body), {
      status: result.status,
      headers: { "Content-Type": "application/json" },
    });
  };
}
