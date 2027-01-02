// @vitest-environment node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyChange,
  denyFeeds,
  getCosts,
  getFeedEndpoints,
  listDecisions,
  repairInstance,
  setCredentials,
} from "./index";
import { decisions } from "./testing";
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
  const baseUrl = `http://127.0.0.1:${port}`;
  return { target: { baseUrl, readerUrl: baseUrl, token, instanceId: "maps.example.org" } };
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
        { values: { key: "s3cret-value" }, seen: { version: 0, identity: 0 }, ...who },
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

  it("leaves a change uncertain that the service failed at, but not one a provider refused", async () => {
    let answer: [number, object] = [500, { error: "internal", message: "see its log" }];
    const target = await serve((_request, response) => json(response, ...answer));
    const repair = () => failure(repairInstance(who, target));
    // It may fail after it has decided.
    expect(await repair()).toMatchObject({ failure: "uncertain", status: 500, kind: "internal" });
    answer = [503, {}];
    expect((await repair()).failure).toBe("uncertain");
    answer = [502, { error: "provider", message: "the provider refused it" }];
    expect(await repair()).toMatchObject({ failure: "refused", kind: "provider" });
    answer = [422, { error: "invalid", message: "no" }];
    expect((await repair()).failure).toBe("refused");
  });

  it("gives no more of an answer than the contract describes, and no secret in what it does", async () => {
    const decision = {
      ...decisions[0],
      // As a later service, or a faulty one, might have it.
      token,
      reason: `entered s3cret-value with ${token}`,
      review: { account: "sg-lta", values: { key: "s3cret-value" } },
      result: { version: 2, refreshToken: "s3cret-value", blockers: [] },
    };
    const target = await serve((_request, response) => json(response, 200, decision));
    const answer = await setCredentials(
      "sg-lta",
      { values: { key: "s3cret-value" }, seen: { version: 1, identity: 1 }, ...who },
      { ...target, secrets: ["s3cret-value"] },
    );
    expect(answer.review).toEqual({ account: "sg-lta" });
    expect(answer.result).toEqual({ version: 2, blockers: [] });
    expect(answer.reason).toBe("entered [redacted] with [redacted]");
    expect(JSON.stringify(answer)).not.toContain("s3cret-value");

    await new Promise((resolve) => server?.close(resolve));
    const list = await serve((_request, response) => json(response, 200, [decision]));
    expect(JSON.stringify(await listDecisions({}, list))).not.toContain(token);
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

describe("what the service tells its readers about a feed", () => {
  const status = {
    instanceId: "maps.example.org",
    graph: { status: "ready" },
    feeds: [
      { id: "fi-digitraffic-events", name: "Digitraffic" },
      {
        id: "de-mobidata-bw-charging",
        endpoints: [
          {
            endpoint: "main",
            acceptedAt: "2027-01-01T10:00:00.000Z",
            standsUntil: "2027-01-01T10:20:00.000Z",
            nextRequestAt: "2027-01-01T10:10:00.000Z",
            later: 1,
          },
          { endpoint: "changes" },
        ],
        unlicensedSources: [{ source: "city-a" }, { source: "city-b", license: "own terms" }],
      },
    ],
  };

  it("reads the addresses and what is left out for its licence, without the token", async () => {
    const options = await serve((_request, response) => json(response, 200, status));
    expect(await getFeedEndpoints("de-mobidata-bw-charging", options)).toEqual({
      endpoints: [
        {
          endpoint: "main",
          acceptedAt: "2027-01-01T10:00:00.000Z",
          standsUntil: "2027-01-01T10:20:00.000Z",
          nextRequestAt: "2027-01-01T10:10:00.000Z",
        },
        { endpoint: "changes" },
      ],
      leftOut: [{ source: "city-a" }, { source: "city-b", license: "own terms" }],
    });
    expect(seen[0]?.url).toBe("/feeds/status");
    expect(JSON.stringify(seen[0]?.headers)).not.toContain(token);
    // One that was never polled has neither, and nor does one the service does not list.
    for (const id of ["fi-digitraffic-events", "gone"])
      expect(await getFeedEndpoints(id, options)).toEqual({ endpoints: [], leftOut: [] });
  });

  it.each([
    ["a restored instance answers no reader", 503, { error: "held" }, "unreachable"],
    ["another instance answers", 200, { ...status, instanceId: "other.example.org" }, "invalid"],
    ["the answer is no status", 200, { feeds: "none" }, "invalid"],
  ] as const)("says so when %s", async (_what, code, body, failed) => {
    const options = await serve((_request, response) => json(response, code, body));
    const error = await failure(getFeedEndpoints("fi-digitraffic-events", options));
    expect(error.failure).toBe(failed);
  });
});
