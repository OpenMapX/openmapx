// @vitest-environment node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { applyChange, denyFeeds, getCosts, setCredentials } from "./index";
import { ConditionsAdministrationError, type ConditionsAdministrationTarget } from "./transport";

const token = "management-token-that-no-answer-may-carry-0001";
const who = { actor: "admin-1", reason: "test" };
let server: Server | undefined;
let seen: IncomingMessage[] = [];

afterEach(async () => {
  seen = [];
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

async function serve(
  answer: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ target: ConditionsAdministrationTarget }> {
  server = createServer((request, response) => {
    seen.push(request);
    request.resume();
    request.on("end", () =>
      // The service answers no browser, and takes any of these headers for one. Node's own fetch sends `sec-fetch-mode`.
      Object.keys(request.headers).some((name) =>
        /^(cookie|origin|sec-fetch-(?!mode).*)$/.test(name),
      )
        ? json(response, 403, { error: "browser", message: "servers only" })
        : answer(request, response),
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { target: { baseUrl: `http://127.0.0.1:${port}`, token, instanceId: "maps.example.org" } };
}
const json = (response: ServerResponse, status: number, body: unknown, headers = {}) =>
  response
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify(body));
async function failure(request: Promise<unknown>): Promise<ConditionsAdministrationError> {
  const error = await request.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ConditionsAdministrationError)) throw new Error("expected a failure");
  expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain(
    token,
  );
  return error;
}

describe("conditions administration transport", () => {
  it("names the instance, carries the token and drops fields the contract lacks", async () => {
    const target = await serve((_request, response) =>
      json(response, 200, { capacity: null, later: "field" }),
    );
    expect(await getCosts(target)).toEqual({ capacity: null });
    expect(seen[0]?.headers).toMatchObject({
      authorization: `Bearer ${token}`,
      "openconditions-instance": "maps.example.org",
    });
    // The rest is what fetch adds to any request. Nothing tells of the administrator.
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual([
      "accept",
      "accept-encoding",
      "accept-language",
      "authorization",
      "connection",
      "host",
      "openconditions-instance",
      "sec-fetch-mode",
      "user-agent",
    ]);
  });

  it("passes a refusal on without the token or what was submitted", async () => {
    const target = await serve((_request, response) =>
      json(
        response,
        422,
        { error: "invalid", message: `no field: s3cret-value, ${token}` },
        { "retry-after": "7" },
      ),
    );
    const error = await failure(
      setCredentials(
        "sg-lta",
        { values: { key: "s3cret-value" }, ...who },
        {
          ...target,
          secrets: ["s3cret-value"],
        },
      ),
    );
    expect(error).toMatchObject({
      failure: "refused",
      status: 422,
      kind: "invalid",
      message: "no field: [redacted], [redacted]",
      retryAfterSeconds: 7,
    });
  });

  it("says that nothing was sent when no connection is made", async () => {
    const { target } = await serve(() => {});
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
    expect(await failure(denyFeeds({ ids: ["a"], ...who }, { target }))).toMatchObject({
      failure: "unreachable",
      status: null,
    });
  });

  it.each([
    ["the connection ends", (_: IncomingMessage, response: ServerResponse) => response.destroy()],
    ["the time runs out", () => {}],
    [
      "the answer is not the contract's",
      (_: IncomingMessage, response: ServerResponse) => json(response, 200, { ok: true }),
    ],
    [
      "the service redirects",
      (_: IncomingMessage, response: ServerResponse) =>
        response.writeHead(307, { location: "http://127.0.0.1:1/" }).end(),
    ],
  ])("calls a change uncertain and a read invalid when %s", async (_case, answer) => {
    const target = { ...(await serve(answer)), timeoutMs: 300 };
    const change = { change: {}, expected: { revision: 1, digest: "a".repeat(64) }, ...who };
    expect((await failure(applyChange(change, target))).failure).toBe("uncertain");
    expect((await failure(getCosts(target))).failure).toBe("invalid");
  });

  it("does not repeat a refusal that is not one", async () => {
    const target = await serve((_request, response) =>
      response.writeHead(500, { "content-type": "text/html" }).end(`<p>${token}</p>`),
    );
    expect(await failure(getCosts(target))).toMatchObject({
      failure: "refused",
      status: 500,
      message: "The service refused the request",
    });
  });
});
