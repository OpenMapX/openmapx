import { createServer } from "node:http";
import { assert, expect, it } from "vitest";

const TRANSITOUS = {
  ref: `main@${"a".repeat(40)}`,
  submodules: { "transitland-atlas": "b".repeat(40) },
  lockedAt: "2026-07-15T00:00:00.000Z",
  lockedBy: "test",
};

it("delegates a CLI bump to the actual paired proposal HTTP operation", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const bytes of request) body += bytes;
    assert.isDefined(request.url);
    calls.push({ url: request.url, body: JSON.parse(body) });
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        ok: true,
        unchanged: false,
        proposed: true,
        proposalId: "00000000-0000-4000-8000-000000000001",
        catalogRevisionId: "e".repeat(64),
        ref: TRANSITOUS.ref,
        previousRef: TRANSITOUS.ref,
        submoduleSha: TRANSITOUS.submodules["transitland-atlas"],
        lockedAt: TRANSITOUS.lockedAt,
        lockedBy: "catalog-review",
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const previous = process.env.DATA_MANAGER_URL;
  process.env.DATA_MANAGER_URL = `http://127.0.0.1:${port}`;
  try {
    const { proposeReviewedCatalog } = await import("../src/commands/transitous-bump");
    const result = await proposeReviewedCatalog("main");
    expect(result).toMatchObject({
      proposed: true,
      proposalId: "00000000-0000-4000-8000-000000000001",
    });
    expect(calls).toEqual([{ url: "/transit/bump", body: { branch: "main" } }]);
  } finally {
    if (previous === undefined) delete process.env.DATA_MANAGER_URL;
    else process.env.DATA_MANAGER_URL = previous;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
