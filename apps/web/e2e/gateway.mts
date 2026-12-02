import { createServer, request as forward } from "node:http";

/**
 * The same-origin topology a Traefik deployment gives: one origin for the page,
 * the API and the tiles. API and tile paths go to the fixture server, every
 * other path to the web server.
 */

const port = Number(process.env.GATEWAY_PORT ?? 4313);
const host = process.env.GATEWAY_HOST ?? "127.0.0.1";
const fixtureOrigin = new URL(process.env.GATEWAY_FIXTURE_ORIGIN ?? "http://127.0.0.1:3001");
const webOrigin = new URL(process.env.GATEWAY_WEB_ORIGIN ?? "http://127.0.0.1:4312");

const server = createServer((incoming, outgoing) => {
  const path = incoming.url ?? "/";
  const target = path.startsWith("/api/") || path.startsWith("/tiles/") ? fixtureOrigin : webOrigin;
  const upstream = forward(
    {
      hostname: target.hostname,
      port: target.port,
      method: incoming.method,
      path,
      headers: {
        ...incoming.headers,
        "x-forwarded-host": incoming.headers.host ?? `${host}:${port}`,
        "x-forwarded-proto": "http",
      },
    },
    (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(outgoing);
    },
  );
  upstream.on("error", (error) => {
    if (!outgoing.headersSent) outgoing.writeHead(502, { "content-type": "text/plain" });
    outgoing.end(`gateway: ${error.message}`);
  });
  incoming.pipe(upstream);
});

server.listen(port, host, () => {
  console.log(`[gateway] listening on http://${host}:${port}`);
});
