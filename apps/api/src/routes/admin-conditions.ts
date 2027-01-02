import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import {
  type AuditAction,
  type ConditionsDecision,
  type ConditionsDenial,
  type ConditionsErrorCode,
  type ConditionsIntake,
  conditionsAdminOperations,
  conditionsIntakeSchema,
} from "@openmapx/core/api-contracts";
import * as conditions from "@openmapx/core/conditions-administration";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { readConditionsAdministration } from "../services/conditions-administration/target";
import { clearWithdrawn } from "../services/conditions-administration/withdrawals";
import { writeAuditLog } from "../utils/audit-log";
import { RateLimiter } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { resolveActors } from "../utils/resolve-actor";
import { declareRouteAuth } from "../utils/route-auth";
import { createAdminRouteRegistrar } from "./admin-contract";

const { ConditionsAdministrationError } = conditions;
type Failure = InstanceType<typeof ConditionsAdministrationError>;
type CallOptions = { target: conditions.ConditionsAdministrationTarget };

/** A configuration naming every feed is the largest body the service takes. */
const CHANGE_BYTES = 4 * 1024 * 1024;
/** Each credential field takes up to 64 KiB, such as a certificate chain. */
const CREDENTIALS_BYTES = 512 * 1024;
/** Releases are far smaller. A larger bundle is imported on the host. */
const BUNDLE_BYTES = 128 * 1024 * 1024;
const TOO_LARGE = "The release bundle is too large";
/** Every process at work tries new importers before a change is in force. */
const SLOW_MS = 170_000;
/** How the service records who acted: it puts this before the name it was given. */
const ACTOR_PREFIX = "api:";

const register = createAdminRouteRegistrar(conditionsAdminOperations, {
  tag: "conditions-admin",
  validationPhase: "preHandler",
  schemaPrefix: "ConditionsAdmin",
});

const REFUSALS: Readonly<Record<string, readonly [number, ConditionsErrorCode]>> = {
  // The original write may have succeeded. Offer lookup before another write.
  conflict: [409, "CONDITIONS_UNCERTAIN"],
  stale: [409, "CONDITIONS_STALE"],
  busy: [409, "CONDITIONS_BUSY"],
  not_found: [404, "CONDITIONS_NOT_FOUND"],
  invalid: [422, "CONDITIONS_REFUSED"],
  malformed: [400, "CONDITIONS_REFUSED"],
  too_large: [413, "CONDITIONS_TOO_LARGE"],
  provider: [502, "CONDITIONS_PROVIDER_FAILED"],
};

/**
 * What the browser is told. The host's own credentials failing is never passed
 * on as the administrator's. Only a request that `decides` something has an
 * outcome to be uncertain about.
 */
function sendFailure(reply: FastifyReply, error: Failure, decides: boolean) {
  const send = (status: number, code: ConditionsErrorCode, message: string) =>
    reply.code(status).send({ error: message, code });
  switch (error.failure) {
    case "unreachable":
      return send(502, "CONDITIONS_UNREACHABLE", "The conditions service does not answer");
    case "uncertain":
      return decides
        ? send(502, "CONDITIONS_UNCERTAIN", "The answer of the conditions service was lost")
        : send(502, "CONDITIONS_FAILED", "The conditions service failed");
    case "invalid":
      return send(502, "CONDITIONS_INVALID_ANSWER", "The conditions service gave no usable answer");
    case "refused": {
      if (error.status === 429) {
        const retryAfter = error.retryAfterSeconds ?? 60;
        return reply
          .code(429)
          .header("Retry-After", String(retryAfter))
          .send({ error: "Too many requests to the conditions service", retryAfter });
      }
      const known = REFUSALS[error.kind ?? ""];
      if (known) return send(...known, error.message);
      if ([401, 403, 421].includes(error.status ?? 0))
        return send(502, "CONDITIONS_NOT_ACCEPTED", "The conditions service refuses this host");
      return send(502, "CONDITIONS_FAILED", "The conditions service failed");
    }
  }
}

/** Ends a body that goes on past the limit, whatever length it announced. What ends it says so. */
function bounded(body: Readable, limit: number): Readable {
  let received = 0;
  const passed = body.pipe(
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.byteLength;
        if (received > limit)
          done(new ConditionsAdministrationError("refused", TOO_LARGE, 413, "too_large"));
        else done(null, chunk);
      },
    }),
  );
  // The rest is read and dropped: a sender looks at the answer once it has sent all.
  passed.once("error", () => body.resume());
  return passed;
}

/** Names the administrators this host still knows. An account that was erased stays an id. */
async function withActorNames<D extends ConditionsDecision>(decisions: readonly D[]): Promise<D[]> {
  const idOf = ({ actor }: ConditionsDecision) =>
    actor.startsWith(ACTOR_PREFIX) ? actor.slice(ACTOR_PREFIX.length) : null;
  const actors = await resolveActors(decisions.map(idOf));
  return decisions.map((decision) => {
    const name = actors.get(idOf(decision) ?? "")?.name;
    return name ? { ...decision, actorName: name } : decision;
  });
}
const named = async (decision: ConditionsDecision) =>
  (await withActorNames([decision]))[0] ?? decision;

/**
 * The administration of the conditions service installed on this server. Only
 * an administrator's own session may use it, and only for the operations
 * registered here: there is no path to any other address of the service, and
 * none to a remote one. The service's token stays in this process.
 */
export async function adminConditionsRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    request.adminSession = await requireAdmin(request);
    // The service keeps the record of who decided. Nobody decides as somebody else.
    if (getAdminSession(request).session.impersonatedBy)
      return reply.code(403).send({ error: "A real administrator session is required" });
  });
  // Below the service's own limit, which all administrators of this host share.
  const limit = new RateLimiter({
    max: 100,
    windowMs: 60_000,
    keyFn: (request) => getAdminSession(request).user.id,
  });
  app.addHook("onClose", async () => limit.destroy());
  app.addHook("onRequest", limit.preHandler());
  // The one upload, a release bundle, is passed on as it arrives.
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) =>
    done(null, payload),
  );

  /** Calls the service, or answers why it cannot be called or what it refused. */
  async function call<T>(
    reply: FastifyReply,
    run: (options: CallOptions) => Promise<T>,
    decides = false,
  ): Promise<T | FastifyReply> {
    const { view, target } = await readConditionsAdministration();
    if (!target)
      return reply.code(503).send({
        error: "No conditions service can be administered here",
        code: "CONDITIONS_NOT_ADMINISTRABLE",
        state: view.state,
      });
    try {
      return await run({ target });
    } catch (error) {
      if (error instanceof ConditionsAdministrationError) return sendFailure(reply, error, decides);
      throw error;
    }
  }

  /**
   * As `call`, for a request that decides something. Where the service's answer is
   * lost, it is asked once what became of the attempt: the service knows it by the
   * name the page gave it, or one of this host's own. A decision is audited, and so
   * is an attempt whose outcome stays unknown, with that name to find it by.
   */
  async function change<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    audit: {
      action: AuditAction;
      targetId?: string;
      /** What was decided about by the service's own record, in place of `targetId`. */
      target?: (answer: T) => string | undefined;
      details?: Record<string, unknown>;
      outcome: (answer: T) => Record<string, unknown>;
      /** The answer as the decision on record gives it; absent where it does not. */
      fromDecision?: (decision: ConditionsDecision) => T | undefined;
      shown?: (answer: T) => Promise<T>;
    },
    run: (options: CallOptions, who: { actor: string; request: string }) => Promise<T>,
  ): Promise<T | FastifyReply> {
    const actor = getAdminSession(request).user.id;
    const given = { ...(request.query as object), ...(request.body as object) };
    const attempt =
      "request" in given && typeof given.request === "string" ? given.request : randomUUID();
    const { action, targetId, target, details, outcome, fromDecision, shown } = audit;
    const record = (result: Record<string, unknown>, about = targetId) =>
      writeAuditLog({
        actorId: actor,
        action,
        targetId: about,
        details: { ...details, request: attempt, ...result },
        request,
      });
    return call(
      reply,
      async (options) => {
        const answer = await run(options, { actor, request: attempt }).catch(
          async (error: unknown) => {
            if (!(error instanceof ConditionsAdministrationError) || error.failure !== "uncertain")
              throw error;
            const found = await conditions.getAttempt(attempt, options).catch(() => null);
            if (fromDecision && found?.state === "decided" && found.decision) {
              const recovered = fromDecision(found.decision);
              if (recovered !== undefined) return recovered;
            }
            await record({ outcome: "uncertain" });
            throw error;
          },
        );
        await record(outcome(answer), target?.(answer));
        // What was just taken back leaves the caches now, not at the next look.
        void clearWithdrawn().catch((error) => request.log.warn(error, "Caches were not cleared"));
        return shown ? shown(answer) : answer;
      },
      true,
    );
  }

  const decided = ({ id, outcome, revision }: ConditionsDecision) => ({
    decision: id,
    outcome,
    ...(revision === undefined ? {} : { revision }),
  });
  /** A request that is answered with the decision it came to. */
  const decision = {
    outcome: decided,
    fromDecision: (found: ConditionsDecision) => found,
    shown: named,
  };
  /** One about an account: audited under the one the service says it changed. */
  const accountDecision = (account: string) => ({
    ...decision,
    targetId: account,
    target: ({ review }: ConditionsDecision) => review.account ?? account,
  });
  const intakeAudit = {
    outcome: (intake: ConditionsIntake) => ({
      outcome: intake.decision ? "restricted" : intake.unsupported ? "unsupported" : "received",
      ...(intake.decision
        ? {
            decision: intake.decision.id,
            revision: intake.decision.revision,
            ...feedDetails(intake.blocked),
          }
        : {}),
      ...(intake.stagingFailure ? { stagingFailure: intake.stagingFailure } : {}),
      ...(intake.release ? { release: intake.release.sequence } : {}),
    }),
    fromDecision: ({ action, id, revision, request, outcome, result }: ConditionsDecision) => {
      const { intake } = result;
      if (
        action === "intake" &&
        outcome === "committed" &&
        intake &&
        !intake.decision &&
        intake.request === request
      )
        return intake;
      if (
        action !== "withdraw" ||
        outcome !== "restricted" ||
        !intake?.decision ||
        intake.decision.id !== id ||
        intake.decision.revision !== revision ||
        intake.request !== request
      )
        return undefined;
      return intake;
    },
  };
  /** A list in an audit entry names the first feeds and counts the rest. */
  const feedDetails = (ids: readonly string[]) => ({ feeds: ids.slice(0, 20), count: ids.length });

  register(app, "getConditionsAdministration", async () => {
    return (await readConditionsAdministration()).view;
  });
  register(app, "getConditionsStatus", (_request, reply) =>
    call(reply, async (options) => {
      const status = await conditions.getStatus(options);
      return { ...status, decisions: await withActorNames(status.decisions) };
    }),
  );
  register(app, "listConditionsFeeds", (_request, reply) => call(reply, conditions.listFeeds));
  register(app, "getConditionsFeed", (request, reply) =>
    call(reply, (options) => conditions.getFeed(request.params.id, options)),
  );
  register(app, "getConditionsFeedEndpoints", (request, reply) =>
    call(reply, ({ target }) => conditions.getFeedEndpoints(request.params.id, { target })),
  );
  register(app, "getConditionsCosts", (_request, reply) => call(reply, conditions.getCosts));
  register(app, "getConditionsPreset", (request, reply) =>
    call(reply, (options) => conditions.getPreset(request.params.kind, request.query, options)),
  );
  register(app, "exportConditionsConfiguration", (_request, reply) =>
    call(reply, conditions.exportConfiguration),
  );
  register(app, "getConditionsRollback", (_request, reply) => call(reply, conditions.getRollback));
  register(app, "listConditionsDecisions", (request, reply) =>
    call(reply, async (options) =>
      withActorNames(await conditions.listDecisions(request.query, options)),
    ),
  );
  register(app, "getConditionsDecision", (request, reply) =>
    call(reply, async (options) =>
      named(await conditions.getDecision(request.params.preview, options)),
    ),
  );
  register(app, "listConditionsAccounts", (_request, reply) =>
    call(reply, conditions.listAccounts),
  );

  register(app, "getConditionsAttempt", (request, reply) =>
    call(reply, async (options) => {
      const { decision, ...attempt } = await conditions.getAttempt(request.params.key, options);
      return { ...attempt, ...(decision ? { decision: await named(decision) } : {}) };
    }),
  );

  register(app, "checkConditionsRelease", (request, reply) =>
    change(request, reply, { action: "conditions.release.check", ...intakeAudit }, (options, who) =>
      conditions.checkRelease({ ...request.body, ...who }, { ...options, timeoutMs: SLOW_MS }),
    ),
  );
  register(
    app,
    "importConditionsRelease",
    async (request, reply) => {
      const body = request.body as unknown;
      if (!(body instanceof Readable))
        return reply
          .code(400)
          .send({ error: "Send the release bundle as the body", code: "CONDITIONS_REFUSED" });
      if (Number(request.headers["content-length"] ?? 0) > BUNDLE_BYTES)
        return reply.code(413).send({ error: TOO_LARGE, code: "CONDITIONS_TOO_LARGE" });
      return change<ConditionsIntake>(
        request,
        reply,
        { action: "conditions.release.import", ...intakeAudit },
        (options, who) => {
          const bundle = bounded(body, BUNDLE_BYTES);
          return conditions
            .conditionsAdministrationRequest<ConditionsIntake>(
              conditions.getImportReleaseUrl({ ...request.query, ...who }),
              {
                ...options,
                method: "POST",
                headers: { "content-type": "application/octet-stream" },
                body: Readable.toWeb(bundle) as ReadableStream,
                schema: conditionsIntakeSchema,
                timeoutMs: SLOW_MS,
              },
            )
            .catch((error: unknown) => {
              // The service never had the whole of it, so it decided nothing.
              throw bundle.errored instanceof ConditionsAdministrationError
                ? bundle.errored
                : error;
            });
        },
      );
    },
    { bodyLimit: BUNDLE_BYTES },
  );
  register(
    app,
    "previewConditionsChange",
    (request, reply) => call(reply, (options) => conditions.previewChange(request.body, options)),
    { bodyLimit: CHANGE_BYTES },
  );

  register(
    app,
    "applyConditionsChange",
    (request, reply) => {
      const { digest, revision } = request.body.expected;
      return change(
        request,
        reply,
        {
          ...decision,
          action: "conditions.change.apply",
          targetId: digest,
          details: { baseRevision: revision },
        },
        (options, who) =>
          conditions.applyChange({ ...request.body, ...who }, { ...options, timeoutMs: SLOW_MS }),
      );
    },
    { bodyLimit: CHANGE_BYTES },
  );

  register(app, "denyConditionsFeeds", (request, reply) =>
    change<ConditionsDenial>(
      request,
      reply,
      {
        action: "conditions.feed.deny",
        details: {
          ...feedDetails(request.body.ids),
          ...(request.body.uses ? { uses: request.body.uses } : {}),
        },
        outcome: ({ revision, denied }) => ({ revision, denied: denied.length }),
        fromDecision: ({ revision, baseRevision, result }) => ({
          revision: revision ?? baseRevision,
          denied: result.denied ?? [],
          unchanged: [],
        }),
      },
      (options, who) => conditions.denyFeeds({ ...request.body, ...who }, options),
    ),
  );
  register(app, "pauseConditionsFeeds", (request, reply) =>
    change(
      request,
      reply,
      { ...decision, action: "conditions.feed.pause", details: feedDetails(request.body.ids) },
      (options, who) => conditions.pauseFeeds({ ...request.body, ...who }, options),
    ),
  );
  register(app, "resumeConditionsFeeds", (request, reply) =>
    change(
      request,
      reply,
      {
        ...decision,
        action: "conditions.feed.resume",
        details: feedDetails(request.body.feeds.map(({ id }) => id)),
      },
      (options, who) => conditions.resumeFeeds({ ...request.body, ...who }, options),
    ),
  );
  register(app, "repairConditions", (request, reply) =>
    change(request, reply, { ...decision, action: "conditions.repair" }, (options, who) =>
      conditions.repairInstance({ ...request.body, ...who }, { ...options, timeoutMs: SLOW_MS }),
    ),
  );

  register(
    app,
    "setConditionsCredentials",
    (request, reply) => {
      const { account } = request.params;
      const values = request.body.values ?? {};
      return change(
        request,
        reply,
        {
          ...accountDecision(account),
          action: "conditions.credential.set",
          details: { fields: Object.keys(values).length },
        },
        (options, who) =>
          conditions.setCredentials(
            account,
            { ...request.body, ...who },
            { ...options, secrets: Object.values(values) },
          ),
      );
    },
    { bodyLimit: CREDENTIALS_BYTES },
  );
  register(app, "revokeConditionsCredentials", (request, reply) => {
    const { account } = request.params;
    return change(
      request,
      reply,
      { ...accountDecision(account), action: "conditions.credential.revoke" },
      (options, who) => conditions.revokeCredentials(account, { ...request.body, ...who }, options),
    );
  });
  register(app, "beginConditionsLogin", (request, reply) =>
    call(reply, (options) => conditions.beginLogin(request.params.account, options)),
  );
  register(app, "completeConditionsLogin", (request, reply) => {
    const { account } = request.params;
    return change(
      request,
      reply,
      { ...accountDecision(account), action: "conditions.login.complete" },
      (options, who) =>
        conditions.completeLogin(
          account,
          { ...request.body, ...who },
          {
            ...options,
            secrets: [request.body.login, request.body.answer],
            timeoutMs: SLOW_MS,
          },
        ),
    );
  });
  register(app, "importConditionsLogin", (request, reply) => {
    const { account } = request.params;
    return change(
      request,
      reply,
      { ...accountDecision(account), action: "conditions.login.import" },
      (options, who) =>
        conditions.importLogin(
          account,
          { ...request.body, ...who },
          { ...options, secrets: [request.body.refreshToken], timeoutMs: SLOW_MS },
        ),
    );
  });
}
