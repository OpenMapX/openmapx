import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { expect, it } from "vitest";
import { createNativeApiClient } from "../src/api/nativeApiClient";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return `http://127.0.0.1:${address.port}`;
}

// Use real HTTP and Node fetch here. The jest-expo environment mocks the transport.
it.each([307, 308])("never forwards a refresh POST after HTTP %i", async (status) => {
  let forwarded = 0;
  let received = 0;
  const target = createServer((_req, res) => {
    forwarded++;
    res.end("{}");
  });
  const source = createServer();
  try {
    const other = await listen(target);
    source.on("request", (req, res) => {
      if (req.method === "POST") received++;
      res.writeHead(status, { Location: `${other}/redirected` }).end();
    });
    const client = createNativeApiClient(await listen(source));
    await expect(
      client.post("/api/integrations/transit/plan/refresh", { refreshToken: "fixture" }),
    ).rejects.toThrow();
    expect(received).toBe(1);
    expect(forwarded).toBe(0);
  } finally {
    source.close();
    target.close();
  }
});
