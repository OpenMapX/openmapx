import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { ConditionsDecision } from "@openmapx/core/api-contracts";
import type { ConditionsAdministrationTarget } from "@openmapx/core/conditions-administration";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  controlledRequestLoggingOptions,
  registerControlledRequestLogging,
  uniformErrorHandler,
} from "../../server-wiring";
import { mockAdminSession } from "../../test/auth";

/**
 * The administration route against a real OpenConditions ingest service. Start
 * one from its own checkout with a disposable PostGIS and no approved feed,
 * with `maps.example.org` as its instance id, and name its administration
 * and reader listeners and the token. The test approves nothing, so no publisher is contacted.
 *
 *   CONDITIONS_SERVICE_TEST_URL=http://127.0.0.1:4101 \
 *   CONDITIONS_SERVICE_TEST_READER_URL=http://127.0.0.1:4100 \
 *   CONDITIONS_SERVICE_TEST_TOKEN=... pnpm exec vitest run \
 *     apps/api/src/routes/__tests__/admin-conditions-service.test.ts
 */
const baseUrl = process.env.CONDITIONS_SERVICE_TEST_URL ?? "";
const token = process.env.CONDITIONS_SERVICE_TEST_TOKEN ?? "";
const target: ConditionsAdministrationTarget = {
  baseUrl,
  readerUrl: process.env.CONDITIONS_SERVICE_TEST_READER_URL ?? "http://127.0.0.1:4100",
  token,
  instanceId: "maps.example.org",
};
// A revoked key is not taken again, so each run on the same database brings its own.
const SECRET = `not-a-real-key-${randomUUID()}`;
const mocks = vi.hoisted(() => ({ administration: vi.fn() }));
vi.mock("../../auth", () => ({
  auth: { api: { getSession: async () => mockAdminSession() } },
}));
vi.mock("../../account/admin-session-policy", () => ({ adminSignInRefusal: async () => {} }));
vi.mock("../../services/conditions-administration/withdrawals", () => ({
  clearWithdrawn: async () => {},
}));
vi.mock("../../services/conditions-administration/target", () => ({
  readConditionsAdministration: mocks.administration,
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: async () => {} }));
vi.mock("../../utils/resolve-actor", () => ({
  resolveActors: async () => new Map([["test-admin-id", { name: "Test Admin" }]]),
}));

let app: FastifyInstance;
let log = "";
const call = async (
  method: "GET" | "POST" | "PUT",
  path: string,
  payload?: InjectOptions["payload"],
  headers?: InjectOptions["headers"],
) => {
  const response = await app.inject({
    method,
    url: `/api/admin/conditions${path}`,
    ...(payload === undefined ? {} : { payload }),
    headers,
  });
  expect(response.body).not.toContain(token);
  expect(response.body).not.toContain(SECRET);
  return { status: response.statusCode, body: response.json() };
};
const review = async <C extends object>(change: C) => {
  const { status, body } = await call("POST", "/preview", { change });
  expect(status).toBe(200);
  return { change, expected: { revision: body.revision, digest: body.digest }, preview: body };
};
const apply = (
  { change, expected }: { change: object; expected: { revision: number; digest: string } },
  reason = "test",
  request?: string,
) => call("POST", "/apply", { change, expected, reason, request });
/** Another limit each time, so that a repeated run has something to change. */
const limit = () => ({ capacity: { databaseBytes: 2e11 + Math.floor(Math.random() * 1e9) } });

describe.runIf(baseUrl && token)("administration of a real conditions service", () => {
  beforeAll(async () => {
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
    await app.register(adminConditionsRoute, { prefix: "/api" });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    expect(log).not.toContain(token);
    expect(log).not.toContain(SECRET);
  });
  beforeEach(() => mocks.administration.mockResolvedValue({ view: { state: "ready" }, target }));

  it("reads every part of the page within its contract", async () => {
    const status = await call("GET", "/status");
    expect(status.body).toMatchObject({ instance: "maps.example.org", feeds: [] });
    // Without the optional second process there is the primary alone.
    expect(status.body.restricted).toBeLessThanOrEqual(status.body.revision);
    expect(status.body.roles.map(({ role }: { role: string }) => role)).toEqual(["primary"]);
    const feeds = await call("GET", "/feeds");
    expect(feeds.body.length).toBeGreaterThan(250);
    const feed = await call("GET", "/feeds/fi-digitraffic-events");
    expect(feed.body.description.destinations).toEqual(["tie.digitraffic.fi"]);
    expect(feed.body.choices).toMatchObject({ outputs: [], endpoints: [{ role: "main" }] });
    expect(feed.body.accessMode).toBe("bulk");
    expect((await call("GET", "/feeds/osm-parking")).body.accessMode).toBe("on_demand");
    const flow = await call("GET", "/feeds/fi-fintraffic-flow");
    expect(flow.body.choices.outputs).toContainEqual(
      expect.objectContaining({ name: "history", needs: ["speeds"] }),
    );
    for (const path of [
      "/accounts",
      "/feeds/fi-digitraffic-events/endpoints",
      "/costs",
      "/configuration",
      "/presets/regional?area=4.7,52.2,5.1,52.5",
      "/decisions?limit=5",
    ])
      expect([path, (await call("GET", path)).status]).toEqual([path, 200]);
    expect((await call("GET", "/feeds/no-such-feed")).body.code).toBe("CONDITIONS_NOT_FOUND");
    // A first installation has no release to go back to.
    expect(await call("GET", "/release/rollback")).toMatchObject({
      status: 422,
      body: { code: "CONDITIONS_REFUSED", error: expect.stringContaining("nothing to go back") },
    });
  });

  it("shows what an approval covers and changes nothing by it", async () => {
    const before = (await call("GET", "/status")).body.revision;
    const { preview } = await review({
      feeds: { "fi-digitraffic-events": {}, "sg-lta-events": { role: "heavy" } },
    });
    expect(preview.feeds).toHaveLength(2);
    expect(preview.feeds[0]).toMatchObject({ actions: ["approve"], role: "primary" });
    expect(preview.feeds[1]).toMatchObject({
      credentials: { reason: expect.stringMatching(/^(missing|revoked)$/) },
      role: "heavy",
    });
    expect(preview.capacity.totals.requestsPerDay.parts).toEqual({ declared: 2 });
    expect((await call("GET", "/status")).body.revision).toBe(before);
  });

  it("applies exactly what was previewed, once, in the administrator's name", async () => {
    const first = await review(limit());
    // It holds the database, and says so by leaving out the warning that nothing does.
    expect(first.preview.capacity.warnings).toEqual([]);
    // What is stored is what the review says, value by value.
    expect(first.preview.differences).toEqual([
      expect.objectContaining({
        part: "limit",
        setting: "databaseBytes",
        now: first.change.capacity.databaseBytes,
      }),
    ]);
    const request = randomUUID();
    const applied = await apply(first, "declare the disk", request);
    expect(applied).toMatchObject({
      status: 200,
      body: {
        outcome: "committed",
        actor: "api:test-admin-id",
        actorName: "Test Admin",
        reason: "declare the disk",
      },
    });
    // A retry must reproduce the whole request, including the recorded reason.
    expect(await apply(first, "declare the disk", request)).toMatchObject({
      status: 200,
      body: { id: applied.body.id },
    });
    expect(await apply(first, "different reason", request)).toMatchObject({
      status: 409,
      body: { code: "CONDITIONS_UNCERTAIN" },
    });
    expect((await call("GET", `/attempts/${request}`)).body).toMatchObject({
      state: "decided",
      decision: { id: applied.body.id, actorName: "Test Admin" },
    });
    // The same once more changes nothing, and the service says so itself.
    expect((await review(first.change)).preview).toMatchObject({
      unchanged: true,
      differences: [],
    });
  });

  it("finds any attempt by its name, and says so when there is none", async () => {
    const request = randomUUID();
    expect((await call("GET", `/attempts/${request}`)).body).toEqual({ state: "none" });
    const repaired = await call("POST", "/repair", { reason: "test", request });
    expect((await call("GET", `/attempts/${request}`)).body).toMatchObject({
      state: "decided",
      decision: { id: repaired.body.id, action: "repair" },
    });
  });

  it("keeps a file as it was given beside what its review covers", async () => {
    const { body: configuration } = await call("GET", "/configuration");
    const { body } = await call("POST", "/preview", { configuration });
    expect(body).toMatchObject({ unchanged: true });
    expect(
      await call("POST", "/preview", { configuration, retained: ["nl-ndw-events"] }),
    ).toMatchObject({ status: 422, body: { code: "CONDITIONS_REFUSED" } });
  });

  it("refuses a stale preview and one that is blocked", async () => {
    const stale = await review(limit());
    await apply(await review(limit()));
    const request = randomUUID();
    expect(await apply(stale, "test", request)).toMatchObject({
      status: 409,
      body: { code: "CONDITIONS_STALE" },
    });
    // The listener has reserved the name, even though it never made a decision.
    expect((await call("GET", `/attempts/${request}`)).body).toEqual({ state: "claimed" });

    const blocked = await review({ feeds: { "no-such-feed": {} } });
    expect(blocked.preview.blockers).toEqual([
      expect.objectContaining({ code: "unknown_feed", feed: "no-such-feed" }),
    ]);
    const refused = (await apply(blocked)).body as ConditionsDecision;
    expect(refused).toMatchObject({ outcome: "refused", result: { blockers: [{}] } });
    expect(refused.revision).toBeUndefined();
  });

  it("takes credentials in, says that they are held and revokes them", async () => {
    const account = async () =>
      (await call("GET", "/accounts")).body.find(
        (entry: { account: string }) => entry.account === "sg-lta",
      );
    const seen = async () => {
      const { version, identity } = await account();
      return { version, identity };
    };
    const before = await seen();
    const enter = {
      values: { api_key: SECRET },
      ...(before.version > 0 ? { access: "same" } : {}),
      seen: before,
      reason: "own key",
    };
    const entered = await call("PUT", "/accounts/sg-lta/credentials", enter);
    expect(entered).toMatchObject({ status: 200, body: { outcome: "committed" } });
    // The dialog of somebody else still shows the account as it was before.
    expect(
      await call("PUT", "/accounts/sg-lta/credentials", { ...enter, access: "same" }),
    ).toMatchObject({ status: 409, body: { code: "CONDITIONS_STALE" } });
    expect(await account()).toMatchObject({ authority: "entered", fields: [{ held: true }] });
    expect(
      await call("PUT", "/accounts/sg-lta/credentials", {
        values: { other: SECRET },
        access: "same",
        seen: await seen(),
        reason: "wrong field",
      }),
    ).toMatchObject({ status: 422, body: { code: "CONDITIONS_REFUSED" } });
    expect((await call("POST", "/accounts/sg-lta/revoke", { reason: "done" })).status).toBe(200);
    expect(await account()).toMatchObject({ authority: "none", fields: [{ held: false }] });
    expect((await call("POST", "/accounts/eumetsat/login")).body.url).toMatch(/^https:\/\//);
  });

  it("denies, repairs and passes on why something cannot be done", async () => {
    const reason = "test";
    expect((await call("POST", "/deny", { ids: ["nl-ndw-events"], reason })).body).toMatchObject({
      revision: expect.any(Number),
    });
    expect((await call("POST", "/repair", { reason })).body.outcome).toBe("committed");
    expect(await call("POST", "/pause", { ids: ["nl-ndw-events"], reason })).toMatchObject({
      status: 422,
      body: { error: expect.stringContaining("not selected") },
    });
    expect(
      (await call("POST", "/resume", { feeds: [{ id: "nl-ndw-events", version: "0.0" }], reason }))
        .status,
    ).toBe(422);
    const bundle = await call("POST", "/release/import?reason=test", Buffer.from("no bundle"), {
      "content-type": "application/octet-stream",
    });
    expect(bundle).toMatchObject({ status: 422, body: { code: "CONDITIONS_REFUSED" } });
  });

  it("is refused with another token or for another instance", async () => {
    for (const other of [
      { ...target, token: "x".repeat(40) },
      { ...target, instanceId: "other.example.org" },
    ]) {
      mocks.administration.mockResolvedValue({ view: { state: "ready" }, target: other });
      expect(await call("GET", "/status")).toMatchObject({
        status: 502,
        body: { code: "CONDITIONS_NOT_ACCEPTED" },
      });
    }
  });
});
