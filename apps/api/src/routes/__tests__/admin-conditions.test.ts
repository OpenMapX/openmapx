import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { conditionsAdminOperations } from "@openmapx/core/api-contracts";
import type { ConditionsAdministrationTarget } from "@openmapx/core/conditions-administration";
import * as sample from "@openmapx/core/conditions-administration/testing";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  controlledRequestLoggingOptions,
  registerControlledRequestLogging,
  uniformErrorHandler,
} from "../../server-wiring";
import { mockAdminSession } from "../../test/auth";
import { makeCsrfGuardHook } from "../../utils/csrf";

// Everything between the browser and the service is real here: the session
// guard, the origin check, the request log and the sockets. Better Auth's
// lookup, the database and the service itself are stood in for.
const TOKEN = "management-token-that-must-stay-in-this-process-01";
const SECRET = "provider-key-that-must-never-come-back";
const ORIGIN = "https://maps.example.org";
const mocks = vi.hoisted(() => ({
  clearWithdrawn: vi.fn(async () => undefined),
  session: vi.fn(),
  refusal: vi.fn(),
  administration: vi.fn(),
  audit: vi.fn(),
  actors: vi.fn(),
}));
vi.mock("../../services/conditions-administration/withdrawals", () => ({
  clearWithdrawn: mocks.clearWithdrawn,
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("../../account/admin-session-policy", () => ({ adminSignInRefusal: mocks.refusal }));
vi.mock("../../services/conditions-administration/target", () => ({
  readConditionsAdministration: mocks.administration,
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: mocks.audit }));
vi.mock("../../utils/resolve-actor", () => ({ resolveActors: mocks.actors }));

type Answer = (request: IncomingMessage, body: Buffer, response: ServerResponse) => void;
let service: Server;
let answer: Answer;
let received: Array<{ request: IncomingMessage; body: Buffer }>;
let target: ConditionsAdministrationTarget;
let app: FastifyInstance;
let log = "";
let adminId = "";
let admins = 0;
/** Each request acts as another administrator, so that none meets the request limit. */
const nextAdmin = async () => {
  adminId = `admin-${++admins}`;
  const session = mockAdminSession();
  return { ...session, user: { ...session.user, id: adminId } };
};

const view = {
  state: "ready",
  serviceId: "ingest",
  version: "1.0.0",
  instanceId: "maps.example.org",
  heavy: { serviceId: "ingest-heavy", state: "enabled" },
};
const json =
  (status: number, body: unknown, headers = {}): Answer =>
  (_request, _body, response) => {
    response
      .writeHead(status, { "content-type": "application/json", ...headers })
      .end(JSON.stringify(body));
  };

beforeAll(async () => {
  service = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      received.push({ request, body });
      // As the service does: these headers make the caller a browser.
      if (
        Object.keys(request.headers).some((name) =>
          /^(cookie|origin|sec-fetch-(?!mode).*)$/.test(name),
        )
      )
        json(403, { error: "browser", message: "servers only" })(request, body, response);
      else answer(request, body, response);
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  target = {
    baseUrl,
    readerUrl: baseUrl,
    token: TOKEN,
    instanceId: "maps.example.org",
  };
  const sink = new Writable({
    write(chunk, _encoding, done) {
      log += String(chunk);
      done();
    },
  });
  const { adminConditionsRoute } = await import("../admin-conditions");
  app = Fastify(controlledRequestLoggingOptions(pino({ level: "trace" }, sink)));
  registerControlledRequestLogging(app);
  app.setErrorHandler(uniformErrorHandler);
  app.addHook("onRequest", makeCsrfGuardHook([ORIGIN]));
  await app.register(adminConditionsRoute, { prefix: "/api" });
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  service?.closeAllConnections();
  await new Promise((resolve) => service?.close(resolve));
});
beforeEach(() => {
  log = "";
  received = [];
  answer = json(500, { error: "internal", message: "unexpected request" });
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.session.mockImplementation(nextAdmin);
  mocks.refusal.mockResolvedValue(undefined);
  mocks.administration.mockResolvedValue({ view, target });
  mocks.actors.mockResolvedValue(new Map([["test-admin-id", { name: "Test Admin" }]]));
});

/** As the administration page sends it: with the session cookie, from the instance's own origin. */
const send = (options: InjectOptions) =>
  app.inject({
    ...options,
    headers: { cookie: "session=1", origin: ORIGIN, ...options.headers },
  });
const expected = { revision: 12, digest: sample.DIGESTS.preview };
const change = { feeds: { "nl-ndw-events": {} } };
const apply = { change, expected, reason: "roadworks" };
/** An account nothing was entered for yet. */
const seen = { version: 0, identity: 0 };
/** What a page calls one attempt of its own. */
const ATTEMPT = "attempt-of-a-page-0001";

/** A valid request for every registered operation. */
const REQUESTS: Record<keyof typeof conditionsAdminOperations, InjectOptions> = {
  getConditionsAdministration: { method: "GET", url: "" },
  getConditionsStatus: { method: "GET", url: "/status" },
  listConditionsFeeds: { method: "GET", url: "/feeds" },
  getConditionsFeed: { method: "GET", url: "/feeds/fi-digitraffic-events" },
  getConditionsFeedEndpoints: { method: "GET", url: "/feeds/fi-digitraffic-events/endpoints" },
  checkConditionsRelease: { method: "POST", url: "/release/check", payload: { reason: "r" } },
  importConditionsRelease: {
    method: "POST",
    url: "/release/import?reason=r",
    payload: Buffer.from("bundle"),
    headers: { "content-type": "application/octet-stream" },
  },
  getConditionsRollback: { method: "GET", url: "/release/rollback" },
  previewConditionsChange: { method: "POST", url: "/preview", payload: { change } },
  applyConditionsChange: { method: "POST", url: "/apply", payload: apply },
  getConditionsCosts: { method: "GET", url: "/costs" },
  getConditionsPreset: { method: "GET", url: "/presets/regional?area=4.7,52.2,5.1,52.5" },
  exportConditionsConfiguration: { method: "GET", url: "/configuration" },
  listConditionsDecisions: { method: "GET", url: "/decisions?limit=5" },
  getConditionsDecision: { method: "GET", url: `/decisions/${sample.DIGESTS.preview}` },
  denyConditionsFeeds: { method: "POST", url: "/deny", payload: { ids: ["a"], reason: "r" } },
  pauseConditionsFeeds: { method: "POST", url: "/pause", payload: { ids: ["a"], reason: "r" } },
  resumeConditionsFeeds: {
    method: "POST",
    url: "/resume",
    payload: { feeds: [{ id: "a", version: "1.3" }], reason: "r" },
  },
  getConditionsAttempt: { method: "GET", url: `/attempts/${ATTEMPT}` },
  repairConditions: { method: "POST", url: "/repair", payload: { reason: "r" } },
  listConditionsAccounts: { method: "GET", url: "/accounts" },
  setConditionsCredentials: {
    method: "PUT",
    url: "/accounts/sg-lta/credentials",
    payload: { values: { api_key: SECRET }, seen, reason: "r" },
  },
  revokeConditionsCredentials: {
    method: "POST",
    url: "/accounts/sg-lta/revoke",
    payload: { reason: "r" },
  },
  beginConditionsLogin: { method: "POST", url: "/accounts/eumetsat/login" },
  completeConditionsLogin: {
    method: "POST",
    url: "/accounts/eumetsat/login/complete",
    payload: { login: "sealed", answer: SECRET, seen, reason: "r" },
  },
  importConditionsLogin: {
    method: "POST",
    url: "/accounts/eumetsat/login/import",
    payload: { refreshToken: SECRET, seen, reason: "r" },
  },
};
const at = (operation: keyof typeof REQUESTS): InjectOptions => ({
  ...REQUESTS[operation],
  url: `/api/admin/conditions${REQUESTS[operation].url}`,
});
const operations = Object.keys(REQUESTS) as Array<keyof typeof REQUESTS>;

describe("who may administer the conditions service", () => {
  it("covers every registered operation", () => {
    expect(operations.sort()).toEqual(Object.keys(conditionsAdminOperations).sort());
  });

  it.each(operations)("%s answers an administrator alone", async (operation) => {
    const request = at(operation);
    const admin = mockAdminSession();
    const refused: Array<[string, () => void, InjectOptions["headers"], number]> = [
      ["an anonymous caller", () => mocks.session.mockResolvedValue(null), {}, 401],
      [
        // An extension's container, or whoever holds one of the platform's own tokens, has no session.
        "a bearer of the service's token",
        () => mocks.session.mockResolvedValue(null),
        { authorization: `Bearer ${TOKEN}`, cookie: "" },
        401,
      ],
      [
        "an ordinary user",
        () => mocks.session.mockResolvedValue({ ...admin, user: { ...admin.user, role: "user" } }),
        {},
        403,
      ],
      [
        "an administrator who skipped the second factor",
        () => mocks.refusal.mockResolvedValue("Sign in with your second factor"),
        {},
        403,
      ],
      [
        "an impersonated administrator",
        () =>
          mocks.session.mockResolvedValue({
            ...admin,
            session: { ...admin.session, impersonatedBy: "other-admin" },
          }),
        {},
        403,
      ],
    ];
    for (const [caller, arrange, headers, status] of refused) {
      arrange();
      const response = await send({ ...request, headers: { ...request.headers, ...headers } });
      expect([caller, response.statusCode]).toEqual([caller, status]);
      mocks.session.mockImplementation(nextAdmin);
      mocks.refusal.mockResolvedValue(undefined);
    }
    // A page of another origin rides on the administrator's cookie, or hides where it is from.
    if (request.method !== "GET")
      for (const origin of ["https://evil.example", "null", undefined]) {
        const headers = { ...request.headers, cookie: "session=1", ...(origin && { origin }) };
        expect((await app.inject({ ...request, headers })).statusCode).toBe(403);
      }
    expect(received).toHaveLength(0);
    expect(mocks.audit).not.toHaveBeenCalled();

    // The administrator gets through, and is the one the service is told of.
    await send(request);
    if (operation === "getConditionsAdministration") return;
    expect(received.length).toBeGreaterThan(0);
    const [{ request: sent, body } = { request: undefined, body: Buffer.alloc(0) }] = received;
    // What the service tells every reader is asked without the token.
    if (operation === "getConditionsFeedEndpoints")
      expect(sent?.headers).not.toHaveProperty("authorization");
    else
      expect(sent?.headers).toMatchObject({
        authorization: `Bearer ${TOKEN}`,
        "openconditions-instance": "maps.example.org",
      });
    for (const header of ["cookie", "origin", "x-forwarded-for", "referer"])
      expect(sent?.headers).not.toHaveProperty(header);
    if (
      request.payload &&
      !Buffer.isBuffer(request.payload) &&
      operation !== "previewConditionsChange"
    )
      expect(JSON.parse(body.toString())).toMatchObject({ actor: adminId });
  });

  it("takes no actor and no target from the request", async () => {
    for (const extra of [{ actor: "somebody-else" }, { baseUrl: "http://evil.example" }]) {
      const response = await send({
        ...at("applyConditionsChange"),
        payload: { ...apply, ...extra },
      });
      expect(response.statusCode).toBe(400);
    }
    for (const url of ["/openapi.json", "/../status", "/admin/v1/status", "/status/extra"])
      expect((await send({ method: "GET", url: `/api/admin/conditions${url}` })).statusCode).toBe(
        404,
      );
    expect(received).toHaveLength(0);
  });
});

describe("what leaves the host", () => {
  it("keeps the token and submitted credentials out of answers, the log and the audit", async () => {
    // The worst service: it repeats all it was sent, in every kind of answer.
    for (const status of [200, 400, 401, 409, 422, 500, 502]) {
      for (const operation of operations) {
        answer = (request, body, response) =>
          json(status, {
            error: status === 409 ? "stale" : "invalid",
            message: `${request.headers.authorization} ${body.toString()}`,
          })(request, body, response);
        const response = await send(at(operation));
        const text = JSON.stringify(response.headers) + response.body;
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(SECRET);
      }
    }
    const written =
      log + JSON.stringify(mocks.audit.mock.calls.map(([{ request: _, ...row }]) => row));
    expect(written).toContain("/api/admin/conditions");
    expect(written).not.toContain(TOKEN);
    expect(written).not.toContain(SECRET);
  });

  it("never lets an answer be stored", async () => {
    answer = json(200, sample.status);
    expect((await send(at("getConditionsStatus"))).headers["cache-control"]).toBe("no-store");
  });

  it("does not sign the administrator out when the service refuses this host", async () => {
    for (const [status, kind] of [
      [401, "unauthorized"],
      [403, "browser"],
      [421, "other_instance"],
    ] as const) {
      answer = json(status, { error: kind, message: "no" });
      const response = await send(at("getConditionsStatus"));
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ code: "CONDITIONS_NOT_ACCEPTED" });
    }
  });
});

describe("changes", () => {
  it("names the administrators this host knows and leaves the others as recorded", async () => {
    answer = json(200, sample.status);
    const { decisions } = (await send(at("getConditionsStatus"))).json();
    expect(decisions.map((row: { actor: string; actorName?: string }) => row.actorName)).toEqual([
      "Test Admin",
      undefined,
    ]);
    expect(decisions[1].actor).toBe("cli:operator");
  });

  it("carries peer supply through status, catalogue, detail, preview and decision", async () => {
    const id = "fi-digitraffic-events";
    const peer = { id, blocked: "received", state: "received" };
    const status = { id, role: "primary", approved: true, adoption: "none", blocked: "received" };
    answer = json(200, { ...sample.status, feeds: [status] });
    expect((await send(at("getConditionsStatus"))).json().feeds).toMatchObject([status]);

    const feed = { ...sample.feedDetail(id), ...peer };
    answer = json(200, [feed]);
    expect((await send(at("listConditionsFeeds"))).json()).toMatchObject([peer]);
    answer = json(200, feed);
    expect((await send(at("getConditionsFeed"))).json()).toMatchObject(peer);

    const restricts = [{ id, why: "received", what: "it is received" }];
    answer = json(200, {
      ...sample.preview,
      feeds: [{ id, actions: ["pause"], role: "primary", state: "received" }],
      restricts,
    });
    expect((await send(at("previewConditionsChange"))).json()).toMatchObject({
      feeds: [{ id, state: "received" }],
      restricts,
    });

    answer = json(200, { ...sample.decisions[0], result: { restricted: restricts } });
    expect((await send(at("getConditionsDecision"))).json().result.restricted).toEqual(restricts);
  });

  it("has what was taken back leave the caches at once", async () => {
    mocks.clearWithdrawn.mockClear();
    await send(at("getConditionsStatus"));
    expect(mocks.clearWithdrawn).not.toHaveBeenCalled();
    answer = json(200, sample.decisions[1]);
    await send(at("pauseConditionsFeeds"));
    expect(mocks.clearWithdrawn).toHaveBeenCalledOnce();
  });

  it("tells the caller to look up an earlier decision on an unverifiable retry", async () => {
    answer = json(409, { error: "conflict", message: "look up the original attempt" });
    const response = await send(at("applyConditionsChange"));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "CONDITIONS_UNCERTAIN" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("passes on when each part of a feed lapses, what a move waits for and what stands still", async () => {
    const timing = {
      interval: { was: 600, now: 3600 },
      coverage: [
        {
          part: "readings",
          endpoint: "main",
          until: "2027-01-01T16:30:00Z",
          expired: false,
          requestFrom: "2027-01-01T16:59:50Z",
          gapSec: 1790,
        },
        { part: "records", endpoint: "sites", until: "2026-12-30T00:00:00Z", expired: true },
      ],
      waits: [{ endpoint: "sites", requestFrom: "2027-01-01T17:20:00Z" }],
    };
    answer = json(200, { ...sample.preview, feeds: [{ ...sample.preview.feeds[0], ...timing }] });
    expect((await send(at("previewConditionsChange"))).json().feeds[0]).toMatchObject(timing);

    const overdue = [{ work: "hourly_summaries", since: "2027-01-01T08:15:00.000Z" }];
    const denied = { id: "a", role: "primary", approved: false, denied: true, adoption: "none" };
    answer = json(200, { ...sample.status, overdue, feeds: [denied] });
    expect((await send(at("getConditionsStatus"))).json()).toMatchObject({
      overdue,
      feeds: [denied],
    });

    const trial = {
      qualification: "over_limit",
      retry: { failures: 2, after: "2027-01-01T17:20:00.000Z" },
      overLimit: { limit: "downloadPerDay", allowed: 5e9, needs: 7e9, own: 4e9 },
    };
    const feeds = [{ ...sample.capacity.feeds[0], ...trial }];
    answer = json(200, { capacity: { ...sample.capacity, feeds } });
    expect((await send(at("getConditionsCosts"))).json().capacity.feeds).toMatchObject([trial]);
  });

  it("passes on values a newer service adds, but no outcome it cannot tell", async () => {
    const status = { ...sample.status, recovery: sample.recovery };
    const added = sample.newer(status, "InstanceStatus", ["Decision.outcome"]);
    answer = json(200, added);
    const response = await send(at("getConditionsStatus"));
    expect(response.json().feeds).toEqual(added.feeds);
    expect(response.json().recovery).toEqual(added.recovery);

    answer = json(200, { ...sample.decisions[0], outcome: sample.NEWER });
    expect((await send(at("applyConditionsChange"))).json()).toMatchObject({
      code: "CONDITIONS_UNCERTAIN",
    });
  });

  it("says that the service cannot be read while it answers no reader", async () => {
    answer = json(503, { error: "held" });
    expect((await send(at("getConditionsFeedEndpoints"))).json()).toMatchObject({
      code: "CONDITIONS_UNREACHABLE",
    });
  });

  it("passes on a stale preview as a conflict and audits nothing", async () => {
    answer = json(409, { error: "stale", message: "the instance is at revision 13" });
    const response = await send(at("applyConditionsChange"));
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      code: "CONDITIONS_STALE",
      error: "the instance is at revision 13",
    });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("passes on the cost reasons from preview through refusal and explicit acceptance", async () => {
    const uncertain = ["database writes may come to 600 of 500 bytes"];
    answer = json(200, {
      ...sample.preview,
      capacity: {
        ...sample.capacity,
        uncertain,
        feeds: sample.capacity.feeds.map((feed) => ({ ...feed, large: true })),
      },
    });
    const preview = await send(at("previewConditionsChange"));
    expect(preview.json().capacity).toMatchObject({
      uncertain,
      feeds: [{ large: true }, { large: true }],
    });

    const blockers = [{ code: "uncertain_cost", message: uncertain[0], remedy: "select less" }];
    answer = json(200, {
      ...sample.decisions[0],
      outcome: "refused",
      revision: undefined,
      result: { blockers },
    });
    const refused = await send(at("applyConditionsChange"));
    expect(refused.json()).toMatchObject({ outcome: "refused", result: { blockers } });
    expect(JSON.parse(received[1]?.body.toString() ?? "null")).not.toHaveProperty("uncertainCost");

    answer = json(200, { ...sample.decisions[0], result: { uncertainCost: uncertain } });
    const configuration = { format: "openconditions-configuration/1", feeds: {} };
    for (const body of [{ change }, { configuration }]) {
      const payload = { ...body, expected, reason: "roadworks", uncertainCost: true };
      const accepted = await send({ ...at("applyConditionsChange"), payload });
      expect(accepted.json()).toMatchObject({
        outcome: "committed",
        result: { uncertainCost: uncertain },
      });
      expect(JSON.parse(received.at(-1)?.body.toString() ?? "null")).toMatchObject({
        ...payload,
        actor: adminId,
      });
    }
  });

  it("answers a blocked apply with the decision and its blockers", async () => {
    answer = json(200, {
      ...sample.decisions[0],
      outcome: "refused",
      revision: undefined,
      result: { blockers: sample.blockers },
    });
    const response = await send(at("applyConditionsChange"));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      outcome: "refused",
      result: { blockers: [{ code: "over_capacity" }] },
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "conditions.change.apply",
        actorId: adminId,
        targetId: sample.DIGESTS.preview,
        details: {
          baseRevision: 12,
          decision: 12,
          outcome: "refused",
          request: expect.stringMatching(/^[\w-]{16,64}$/),
        },
      }),
    );
  });

  it("looks up what became of an apply whose answer was lost", async () => {
    answer = (request, body, response) =>
      request.method === "POST"
        ? response.destroy()
        : json(200, { state: "decided", decision: sample.decisions[0] })(request, body, response);
    const response = await send(at("applyConditionsChange"));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ outcome: "committed", actorName: "Test Admin" });
    const sent = JSON.parse(received[0]?.body.toString() ?? "null");
    expect(sent.request).toMatch(/^[a-z0-9-]{16,63}$/);
    expect(received.map(({ request }) => request.url)).toEqual([
      "/admin/v1/apply",
      `/admin/v1/attempts/${sent.request}`,
    ]);
  });

  it.each([
    "denyConditionsFeeds",
    "pauseConditionsFeeds",
    "resumeConditionsFeeds",
    "repairConditions",
    "setConditionsCredentials",
    "revokeConditionsCredentials",
    "completeConditionsLogin",
    "importConditionsLogin",
  ] as const)("finds what %s came to by the name of the attempt", async (operation) => {
    const found = { ...sample.decisions[1], result: { denied: ["a"] } };
    // The service did decide, and failed at the answer.
    answer = (request, body, response) =>
      request.method === "GET"
        ? json(200, { state: "decided", decision: found })(request, body, response)
        : json(500, { error: "internal", message: "see its log" })(request, body, response);
    const request = at(operation);
    const payload = { ...(request.payload as object), request: ATTEMPT };
    const response = await send({ ...request, payload });
    expect(response.statusCode).toBe(200);
    expect(received).toHaveLength(2);
    expect(JSON.parse(received[0]?.body.toString() ?? "")).toMatchObject({ request: ATTEMPT });
    expect(received[1]?.request.url).toBe(`/admin/v1/attempts/${ATTEMPT}`);
    expect(response.json()).toMatchObject(
      operation === "denyConditionsFeeds" ? { revision: 11, denied: ["a"] } : { id: 11 },
    );
    expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({ request: ATTEMPT });
  });

  it("does not take an attempt that is still tried, or that it cannot ask about, for decided", async () => {
    for (const state of [
      json(200, { state: "claimed" }),
      json(200, { state: "running", decision: sample.decisions[1] }),
      json(200, { state: "none" }),
      json(500, {}),
    ]) {
      mocks.audit.mockClear();
      answer = (request, body, response) =>
        request.method === "GET" ? state(request, body, response) : response.destroy();
      const response = await send(at("applyConditionsChange"));
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ code: "CONDITIONS_UNCERTAIN" });
      expect(mocks.audit).toHaveBeenCalledOnce();
      expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({ outcome: "uncertain" });
    }
    // The page asks again itself, as often as it likes.
    for (const state of ["running", "claimed"]) {
      answer = json(200, { state });
      expect((await send(at("getConditionsAttempt"))).json()).toEqual({ state });
    }
  });

  it("looks up what came of a change whose answer cannot be read, and records it", async () => {
    const unreadable = json(200, { later: "format" });
    let known: unknown = { state: "none" };
    answer = (request, body, response) =>
      (request.method === "GET" ? json(200, known) : unreadable)(request, body, response);
    const lost = await send(at("repairConditions"));
    expect(lost.json()).toMatchObject({ code: "CONDITIONS_UNCERTAIN" });
    expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({ outcome: "uncertain" });
    known = { state: "decided", decision: sample.decisions[1] };
    expect((await send(at("repairConditions"))).json()).toMatchObject({ id: 11 });
  });

  it("calls nothing uncertain that decides nothing", async () => {
    answer = (_request, _body, response) => response.destroy();
    for (const operation of ["previewConditionsChange", "beginConditionsLogin"] as const)
      expect((await send(at(operation))).json()).toMatchObject({ code: "CONDITIONS_FAILED" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each(["applyConditionsChange", "denyConditionsFeeds", "setConditionsCredentials"] as const)(
    "says and records that the outcome of %s is uncertain",
    async (operation) => {
      answer = (_request, _body, response) => response.destroy();
      const response = await send(at(operation));
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ code: "CONDITIONS_UNCERTAIN" });
      expect(mocks.audit).toHaveBeenCalledOnce();
      expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({ outcome: "uncertain" });
    },
  );

  it.each(["id", "committed"])(
    "preserves protocol fields when the submitted value is %s",
    async (secret) => {
      answer = json(200, {
        ...sample.decisions[0],
        action: "credentials",
        reason: `entered ${secret}`,
      });
      const response = await send({
        ...at("setConditionsCredentials"),
        payload: { values: { api_key: secret }, seen, reason: "replacement" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: 12,
        outcome: "committed",
        reason: "entered [redacted]",
      });
      expect(mocks.audit).toHaveBeenCalledOnce();
      expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({
        decision: 12,
        outcome: "committed",
      });
    },
  );

  it("reports uncertainty when a decision contains a submitted value in a dynamic key", async () => {
    answer = json(200, { ...sample.decisions[0], result: { counts: { [SECRET]: 1 } } });
    const response = await send(at("setConditionsCredentials"));
    expect(response.json()).toMatchObject({ code: "CONDITIONS_UNCERTAIN" });
    expect(response.body).not.toContain(SECRET);
    expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({ outcome: "uncertain" });
  });

  it("records which account was changed and never a field's value", async () => {
    answer = json(200, { ...sample.decisions[0], action: "credentials" });
    expect((await send(at("setConditionsCredentials"))).statusCode).toBe(200);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "conditions.credential.set",
        targetId: "sg-lta",
        details: {
          fields: 1,
          decision: 12,
          outcome: "committed",
          revision: 12,
          request: expect.any(String),
        },
      }),
    );
  });

  it("audits an account under the one the service says it changed", async () => {
    answer = json(200, { ...sample.decisions[0], action: "login", review: { account: "other" } });
    const response = await send(at("completeConditionsLogin"));
    expect(response.statusCode).toBe(200);
    // And the service is told which one the page was about, so that it can refuse another.
    expect(received[0]?.request.url).toBe("/admin/v1/logins/eumetsat/complete");
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "conditions.login.complete", targetId: "other" }),
    );
  });

  it("refuses what the service's contract does, before the service is called", async () => {
    const configuration = { format: "openconditions-configuration/1", feeds: {} };
    for (const [operation, payload] of [
      ["previewConditionsChange", {}],
      ["previewConditionsChange", { change, uncertainCost: true }],
      ["applyConditionsChange", { ...apply, uncertainCost: false }],
      ["applyConditionsChange", { ...apply, uncertainCost: "true" }],
      ["previewConditionsChange", { change, configuration }],
      ["previewConditionsChange", { change: { feeds: { "Not-An-Id": {} } } }],
      ["applyConditionsChange", { ...apply, change: { feeds: { a: { cadence: { "?": 60 } } } } }],
      ["setConditionsCredentials", { values: { "API-Key": "x" }, seen, reason: "r" }],
      ["setConditionsCredentials", { values: { api_key: "x" }, reason: "r" }],
      ["resumeConditionsFeeds", { ids: ["a"], reason: "r" }],
      ["repairConditions", { reason: "   " }],
    ] as const)
      expect([operation, (await send({ ...at(operation), payload })).statusCode]).toEqual([
        operation,
        400,
      ]);
    expect(received).toHaveLength(0);
  });

  it.each([true, false])(
    "audits a committed withdrawal when staging fails (lost response: %s)",
    async (lost) => {
      const intake = {
        request: ATTEMPT,
        publisher: "OpenConditions",
        currentUntil: "2027-02-01T00:00:00.000Z",
        offered: [],
        decision: { id: 12, revision: 12 },
        stagingFailure: "invalid_content",
        withdrawn: [sample.DIGESTS.staged],
        blocked: ["nl-ndw-events"],
      };
      const decision = {
        ...sample.decisions[0],
        action: "withdraw",
        request: ATTEMPT,
        outcome: "restricted",
        result: { intake },
      };
      answer = (request, body, response) => {
        if (lost && request.method !== "GET") return void response.destroy();
        json(200, lost ? { state: "decided", decision } : intake)(request, body, response);
      };
      const response = await send({
        ...at("checkConditionsRelease"),
        payload: { reason: "update", request: ATTEMPT },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject(intake);
      expect(mocks.audit).toHaveBeenCalledOnce();
      expect(mocks.audit.mock.calls[0]?.[0].details).toMatchObject({
        decision: 12,
        revision: 12,
        outcome: "restricted",
        stagingFailure: "invalid_content",
        feeds: ["nl-ndw-events"],
        count: 1,
      });
    },
  );

  it("recovers a successful release check without claiming a withdrawal", async () => {
    const intake = {
      request: ATTEMPT,
      publisher: "OpenConditions",
      currentUntil: "2027-02-01T00:00:00.000Z",
      offered: [],
      withdrawn: [],
      blocked: [],
    };
    const decision = {
      ...sample.decisions[0],
      action: "intake",
      request: ATTEMPT,
      result: { intake },
    };
    answer = (request, body, response) =>
      request.method === "GET"
        ? json(200, { state: "decided", decision })(request, body, response)
        : response.destroy();
    const response = await send({
      ...at("checkConditionsRelease"),
      payload: { reason: "update", request: ATTEMPT },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(intake);
    expect(mocks.audit.mock.calls[0]?.[0].details).toEqual({
      request: ATTEMPT,
      outcome: "received",
    });
  });

  it("streams a release bundle on with the reason and the administrator", async () => {
    answer = json(200, {
      publisher: "OpenConditions",
      currentUntil: "2027-02-01T00:00:00.000Z",
      offered: [],
      release: { sequence: 12, digest: sample.DIGESTS.staged },
      withdrawn: [],
      blocked: [],
    });
    expect((await send(at("importConditionsRelease"))).statusCode).toBe(200);
    expect(received[0]?.body.toString()).toBe("bundle");
    const url = new URL(received[0]?.request.url ?? "", target.baseUrl);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      actor: adminId,
      reason: "r",
      request: expect.any(String),
    });
  });

  it("bounds every body before the service is called", async () => {
    const large = (bytes: number) => "x".repeat(bytes);
    for (const [operation, payload] of [
      ["previewConditionsChange", { change, pad: large(4 * 1024 * 1024) }],
      ["setConditionsCredentials", { values: { a: large(512 * 1024) }, seen, reason: "r" }],
      ["denyConditionsFeeds", { ids: ["a"], reason: large(1024 * 1024) }],
    ] as const)
      expect((await send({ ...at(operation), payload })).statusCode).toBe(413);
    const announced = await send({
      ...at("importConditionsRelease"),
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(128 * 1024 * 1024 + 1),
      },
    });
    expect(announced.statusCode).toBe(413);
    expect(announced.json()).toMatchObject({ code: "CONDITIONS_TOO_LARGE" });
    expect(received).toHaveLength(0);
  });

  it("refuses a bundle that turns out too large, with no doubt about what became of it", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    // A bare socket sends on while it is answered, as a browser or proxy does.
    const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    let heard = "";
    socket.on("data", (chunk) => {
      heard += String(chunk);
    });
    const part = Buffer.concat([
      Buffer.from("100000\r\n"),
      Buffer.alloc(0x100000),
      Buffer.from("\r\n"),
    ]);
    try {
      await pipeline(
        function* () {
          yield `POST ${at("importConditionsRelease").url} HTTP/1.1\r\nhost: maps.example.org\r\n`;
          yield `cookie: session=1\r\norigin: ${ORIGIN}\r\ncontent-type: application/octet-stream\r\n`;
          // No length is announced.
          yield "transfer-encoding: chunked\r\n\r\n";
          for (let sent = 0; sent < 160; sent += 1) yield part;
          yield "0\r\n\r\n";
        },
        socket,
        { end: false },
      );
      await vi.waitFor(() => expect(heard).toContain("CONDITIONS_TOO_LARGE"));
      expect(heard).toMatch(/^HTTP\/1\.1 413 /);
    } finally {
      socket.destroy();
    }
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(received).toHaveLength(0);
  }, 5_000);
});

describe("a service that is not there", () => {
  it("says so without doubt when nothing was sent", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    mocks.administration.mockResolvedValue({
      view,
      target: { ...target, baseUrl: `http://127.0.0.1:${port}` },
    });
    const response = await send(at("denyConditionsFeeds"));
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ code: "CONDITIONS_UNREACHABLE" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each(["not_installed", "remote", "service_off", "unsupported"])(
    "refuses every operation while the installation is %s",
    async (state) => {
      mocks.administration.mockResolvedValue({ view: { ...view, state }, target: null });
      for (const operation of operations) {
        const response = await send(at(operation));
        if (operation === "getConditionsAdministration") {
          expect(response.json()).toMatchObject({ state });
          continue;
        }
        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({ code: "CONDITIONS_NOT_ADMINISTRABLE", state });
      }
      expect(received).toHaveLength(0);
    },
  );

  it("limits what one administrator may ask", async () => {
    // The bucket refills as time passes. Here it does when the test says so.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      mocks.session.mockResolvedValue(mockAdminSession());
      answer = json(200, sample.status);
      const ask = async () => (await send(at("getConditionsStatus"))).statusCode;
      const statuses = [];
      for (let index = 0; index < 101; index += 1) statuses.push(await ask());
      expect(statuses.filter((status) => status === 200)).toHaveLength(100);
      expect(statuses.at(-1)).toBe(429);
      clock.mockReturnValue(Date.now() + 600);
      expect([await ask(), await ask()]).toEqual([200, 429]);
    } finally {
      clock.mockRestore();
    }
  });

  it("passes on how long to wait", async () => {
    answer = json(429, { error: "too_many_requests", message: "x" }, { "retry-after": "12" });
    const response = await send(at("getConditionsStatus"));
    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("12");
  });
});
