import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, assert, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import { runUpdateApply, runUpdateCheck } from "../src/lib/system-update";
import { SystemUpdateReceiptStore } from "../src/lib/system-update-receipt";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function fixture(mode = "success") {
  const root = mkdtempSync(join(tmpdir(), "openmapx-update-client-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("OPENMAPX_RELEASE", "main");
  const manifest: services.ReleaseManifest = {
    schemaVersion: 1,
    release: "candidate",
    images: Object.fromEntries(
      services.RELEASE_IMAGE_NAMES.map((id) => [
        id,
        `ghcr.io/openmapx/${id}@sha256:${"a".repeat(64)}`,
      ]),
    ) as services.ReleaseManifest["images"],
    ...releaseProvenance(),
  };
  const checked = services.cacheReleaseManifest(root, manifest, { ociDigest: null });
  const sessionFile = join(root, "session");
  writeFileSync(sessionFile, "better-auth.session_token=synthetic.signed", { mode: 0o600 });
  const requests: Array<{
    method: string;
    url: string;
    key?: string;
    body: Record<string, unknown>;
    cookie?: string;
  }> = [];
  const updateJobId = randomUUID(),
    checkJobId = randomUUID();
  let updatePosts = 0,
    checkPosts = 0,
    polls = 0,
    startedJobs = 0,
    responsesLost = mode === "lost-after-enqueue",
    finished = mode !== "timeout";
  const updateRequests = new Map<string, { body: string; jobId: string }>();
  const preview = services.buildPlatformConfigurationPreview({
    actorId: "admin",
    previewId: randomUUID(),
    authPolicyRevision: "d".repeat(64),
    sourceRevision: randomUUID(),
    currentRevisionId: null,
    expectedCurrentRevisionId: null,
    changes: { version: 1 },
    env: {
      DOMAIN: "maps.example.test",
      ACME_EMAIL: "admin@example.test",
      OPENMAPX_RELEASE: "main",
    },
    services: [],
  });
  const detail = (id: string, type: string, result: unknown) => ({
    id,
    type,
    payload: {},
    error: null,
    progress: 100,
    createdBy: "admin",
    actorLabel: "Admin",
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: new Date().toISOString(),
    cancelable: false,
    source: "application",
    initiator: null,
    status: "succeeded",
    result,
    logs: [],
    stages: [],
  });
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = raw ? JSON.parse(raw) : {};
    const { method, url } = req;
    assert.isDefined(method);
    assert.isDefined(url);
    requests.push({
      method,
      url,
      key: req.headers["idempotency-key"] as string | undefined,
      body,
      cookie: req.headers.cookie,
    });
    res.setHeader("content-type", "application/json");
    const send = (value: unknown, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    if (req.url === "/api/me")
      return send({
        user: {
          id: "admin",
          name: "Admin",
          email: "admin@example.test",
          emailVerified: true,
          image: null,
          role: mode === "nonadmin" ? "user" : "admin",
        },
        session: { expiresAt: new Date(Date.now() + 3600000).toISOString() },
      });
    if (req.url?.startsWith("/api/admin/jobs?")) {
      if (mode === "active") {
        const {
          result: _result,
          logs: _logs,
          stages: _stages,
          ...summary
        } = detail(randomUUID(), "service.batch.run", null);
        return send({ jobs: [{ ...summary, actor: null, status: "running" }], total: 1 });
      }
      return send({ jobs: [], total: 0 });
    }
    // A later API's response: fields this release does not know, at every level.
    const later = mode === "later-api" ? { laterField: { any: "value" } } : {};
    if (req.url === "/api/admin/system")
      return send({
        ...later,
        deployment: {
          dockerAvailable: true,
          composeRendered: true,
          hostControlConfigured: true,
          maintenanceReady: true,
        },
        images: [],
        release: {
          ...later,
          configuredSelector: "main",
          currentReleaseId: "running",
          availableReleaseId: checked.releaseId,
          availableDigest:
            mode === "republished"
              ? "e".repeat(64)
              : mode === "malformed-digest"
                ? "not-a-digest"
                : checked.manifestDigest,
          ...(mode === "unknown"
            ? {}
            : {
                availableExtensionProtocols: { ...later, platform: "1.0", webPlatform: "2.0" },
                availableIncompatibleExtensions:
                  mode === "incompatible" || mode === "later-api"
                    ? [
                        {
                          ...later,
                          extensionId: "maps",
                          kind: "integration",
                          id: "overlay",
                          reason: "webPlatform",
                          required: "1.0",
                        },
                        {
                          extensionId: "maps",
                          kind: "service",
                          id: "tiles",
                          reason: "platform",
                          required: "1.0",
                        },
                        {
                          extensionId: "weather",
                          kind: "extension",
                          id: "weather",
                          reason: "platform",
                          required: "1.3",
                        },
                      ]
                    : [],
              }),
        },
      });
    if (req.url === "/api/admin/platform/configuration")
      return send({
        expectedCurrentRevisionId: null,
        configuration: preview.configuration,
        values: preview.values,
        sources: preview.sources,
        pending: [],
      });
    if (req.method === "POST" && req.url === "/api/admin/system/updates/check") {
      checkPosts++;
      return send({ ok: true, jobId: checkJobId });
    }
    if (req.url?.startsWith(`/api/admin/jobs/${checkJobId}`))
      return send(detail(checkJobId, "system.update", { operation: "check" }));
    if (req.method === "POST" && req.url === "/api/admin/system/updates/apply") {
      updatePosts++;
      if (mode === "forbidden") return send({ error: "denied" }, 403);
      if (mode === "renew-session" && updatePosts === 1)
        return send({ error: "session expired" }, 401);
      if (mode === "lost-update" && updatePosts === 1) return send({ error: "unknown" }, 503);
      if (mode === "lost-after-enqueue") {
        // As the route: a key starts one job, a replay with the same body
        // answers with it, the key with another body is refused.
        const key = String(req.headers["idempotency-key"]);
        const retained = updateRequests.get(key);
        if (retained && retained.body !== JSON.stringify(body))
          return send({ error: "Idempotency-Key belongs to another update request" }, 409);
        if (!retained) {
          startedJobs++;
          updateRequests.set(key, { body: JSON.stringify(body), jobId: updateJobId });
        }
        if (responsesLost) return send({ error: "unknown" }, 503);
        return send({ ok: true, jobId: updateJobId });
      }
      return send({ ok: true, jobId: updateJobId });
    }
    if (req.url?.startsWith(`/api/admin/jobs/${updateJobId}`)) {
      polls++;
      if (mode === "restart" && polls < 3) return send({ error: "restarting" }, 503);
      const job = detail(
        updateJobId,
        "system.update",
        mode === "incomplete"
          ? {
              operation: "apply",
              configuration: {
                outcome: "committed",
                revisionId: `cfg1_${"a".repeat(43)}`,
                enabledServiceIds: ["api"],
                followUp: "complete",
                cleanupFailed: false,
                registryUpdateFailed: true,
              },
            }
          : { operation: "apply", updateId: randomUUID(), outcome: "committed" },
      );
      if (mode === "partial")
        Object.assign(job, {
          status: "failed",
          error:
            "The update stopped after the database migration. Finish it, or return to running with the backup pre-update-1.",
          result: { operation: "apply", outcome: "partial" },
        });
      if (!finished) Object.assign(job, { status: "running", result: null, finishedAt: null });
      return send(job);
    }
    return send({ error: "unexpected" }, 400);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    options: {
      infraDir: root,
      apiOrigin: origin,
      allowLoopbackHttp: true,
      sessionFile,
      receipt: join(root, "update.json"),
      releaseId: checked.releaseId,
      manifestDigest: checked.manifestDigest,
      pollMs: 2,
      timeoutMs: mode === "timeout" ? 2000 : 10000,
    },
    checked,
    requests,
    counts: () => ({ updatePosts, checkPosts }),
    startedJobs: () => startedJobs,
    deliverResponses() {
      responsesLost = false;
    },
    posts: () => requests.filter((r) => r.method === "POST").map((r) => r.url),
    finish() {
      finished = true;
    },
  };
}
it("sends the exact checked release to the update job as the administrator session, which takes the backup", async () => {
  const f = await fixture();
  await runUpdateApply(f.options);
  expect(f.requests.every((r) => r.cookie === "better-auth.session_token=synthetic.signed")).toBe(
    true,
  );
  expect(f.posts()).toEqual(["/api/admin/system/updates/apply"]);
  const sent = f.requests.find((r) => r.url === "/api/admin/system/updates/apply");
  expect(sent?.body).toEqual({
    confirmation: "UPDATE OPENMAPX",
    createBackup: true,
    releaseId: f.checked.releaseId,
    expectedDigest: f.checked.manifestDigest,
  });
  expect(sent?.key).toMatch(/^update:/);
  expect(f.requests.some((r) => r.url.includes("/backups"))).toBe(false);
});
it("sends --no-backup as createBackup: false and keeps the choice in the receipt", async () => {
  const f = await fixture();
  await runUpdateApply({ ...f.options, createBackup: false });
  expect(f.requests.find((r) => r.url === "/api/admin/system/updates/apply")?.body).toMatchObject({
    createBackup: false,
  });
  const receipt = new SystemUpdateReceiptStore(f.options.receipt).read();
  expect(receipt.createBackup).toBe(false);
  expect(Object.keys(receipt.steps)).toEqual(["update"]);
});
it("prints the extensions the checked release cannot run before it sends the update, and continues", async () => {
  const f = await fixture("incompatible");
  const printed: string[] = [];
  await runUpdateApply({
    ...f.options,
    print: (line) => {
      printed.push(line);
      if (f.counts().updatePosts > 0) throw Error("printed after the update was sent");
    },
  });
  expect(printed).toEqual([
    "After this update, OpenMapX will disable 2 extensions that this release cannot run: maps, weather. Update or remove them first, or continue and update them once compatible versions exist.",
    "maps integration overlay needs webPlatform 1.0",
    "maps service tiles needs platform 1.0",
    "weather extension weather needs platform 1.3",
  ]);
  expect(f.counts().updatePosts).toBe(1);
});
it("reads a later API's status, with fields this release does not know, before it sends the update", async () => {
  const f = await fixture("later-api");
  const printed: string[] = [];
  await runUpdateApply({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([
    "After this update, OpenMapX will disable 2 extensions that this release cannot run: maps, weather. Update or remove them first, or continue and update them once compatible versions exist.",
    "maps integration overlay needs webPlatform 1.0",
    "maps service tiles needs platform 1.0",
    "weather extension weather needs platform 1.3",
  ]);
  expect(f.counts().updatePosts).toBe(1);
});
it("says a checked release without extension versions cannot be checked in advance", async () => {
  const f = await fixture("unknown");
  const printed: string[] = [];
  await runUpdateApply({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([
    "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.",
  ]);
  expect(f.counts().updatePosts).toBe(1);
});
it("treats a checked release published again under the same id as unknown", async () => {
  const f = await fixture("republished");
  const printed: string[] = [];
  await runUpdateApply({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([
    "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.",
  ]);
});
it("prints nothing about extensions when the checked release can run all of them", async () => {
  const f = await fixture();
  const printed: string[] = [];
  await runUpdateApply({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([]);
});
it.each([true, false])(
  "keeps the original backup choice on resume (backup=%s)",
  async (createBackup) => {
    const f = await fixture();
    await runUpdateApply({ ...f.options, createBackup });
    const before = f.counts();
    await expect(
      runUpdateApply({ ...f.options, resume: true, createBackup: !createBackup }),
    ).rejects.toThrow(/backup choice/);
    expect(f.counts()).toEqual(before);
    await runUpdateApply({ ...f.options, resume: true, createBackup });
    expect(f.counts()).toEqual(before);
  },
);
it.each(["active", "nonadmin", "forbidden"])("stops safely on %s", async (mode) => {
  const f = await fixture(mode);
  await expect(runUpdateApply(f.options)).rejects.toThrow();
  expect(f.counts().updatePosts).toBe(mode === "forbidden" ? 1 : 0);
  if (mode === "forbidden") {
    expect(new SystemUpdateReceiptStore(f.options.receipt).read().steps.update.finalStatus).toBe(
      403,
    );
    await expect(runUpdateApply({ ...f.options, resume: true })).rejects.toThrow();
    expect(f.counts().updatePosts).toBe(1);
  }
});
it("replays an unknown update acceptance with its original key and exact body", async () => {
  const f = await fixture("lost-update");
  await runUpdateApply(f.options);
  const posts = f.requests.filter((r) => r.url === "/api/admin/system/updates/apply");
  expect(posts).toHaveLength(2);
  expect(posts[0]).toEqual(posts[1]);
});
it("resumes an update whose acceptance was lost and observes the job it started", async () => {
  const f = await fixture("lost-after-enqueue");
  await expect(runUpdateApply({ ...f.options, timeoutMs: 300 })).rejects.toThrow(/resume/);
  expect(f.startedJobs()).toBe(1);
  expect(new SystemUpdateReceiptStore(f.options.receipt).read().steps.update.finalStatus).toBe(
    undefined,
  );
  f.deliverResponses();
  await expect(runUpdateApply({ ...f.options, resume: true })).resolves.toEqual({
    jobId: expect.any(String),
  });
  expect(f.startedJobs()).toBe(1);
  const posts = f.requests.filter((r) => r.url === "/api/admin/system/updates/apply");
  expect(posts.length).toBeGreaterThan(1);
  expect(new Set(posts.map((post) => JSON.stringify([post.key, post.body]))).size).toBe(1);
});
it("records the refusal of a key reused with another body as final and starts nothing", async () => {
  const f = await fixture("lost-after-enqueue");
  await expect(runUpdateApply({ ...f.options, timeoutMs: 300 })).rejects.toThrow(/resume/);
  f.deliverResponses();
  // A second receipt that kept the first one's key but not its body.
  const original = JSON.parse(readFileSync(f.options.receipt, "utf8"));
  original.createBackup = false;
  original.steps.update.body.createBackup = false;
  const reused = join(dirname(f.options.receipt), "reused.json");
  writeFileSync(reused, JSON.stringify(original), { mode: 0o600 });
  const options = { ...f.options, receipt: reused, createBackup: false, resume: true };
  await expect(runUpdateApply(options)).rejects.toThrow();
  expect(new SystemUpdateReceiptStore(reused).read().steps.update.finalStatus).toBe(409);
  const posts = f.counts().updatePosts;
  await expect(runUpdateApply(options)).rejects.toThrow();
  expect(f.counts().updatePosts).toBe(posts);
  expect(f.startedJobs()).toBe(1);
});
it("observes the original job through API restarts", async () => {
  const f = await fixture("restart");
  await runUpdateApply(f.options);
  expect(f.counts().updatePosts).toBe(1);
});
it("resumes an observation timeout without sending the update again", async () => {
  const f = await fixture("timeout");
  await expect(runUpdateApply(f.options)).rejects.toThrow(/resume|timed out/i);
  expect(f.counts().updatePosts).toBe(1);
  f.finish();
  await runUpdateApply({ ...f.options, resume: true, timeoutMs: 10000 });
  expect(f.counts().updatePosts).toBe(1);
});
it("does not claim success for a job without a committed update", async () => {
  const f = await fixture("incomplete");
  await expect(runUpdateApply(f.options)).rejects.toThrow(/not confirmed complete/);
  expect(f.counts().updatePosts).toBe(1);
});
it("names the job's own reason when the update did not commit", async () => {
  const f = await fixture("partial");
  await expect(runUpdateApply(f.options)).rejects.toThrow(
    "Original administrative job failed: The update stopped after the database migration.",
  );
});
it("refreshes an expired session and resumes the same request", async () => {
  const f = await fixture("renew-session");
  await expect(runUpdateApply(f.options)).rejects.toThrow(/refresh.*session.*resume/i);
  expect(
    new SystemUpdateReceiptStore(f.options.receipt).read().steps.update.finalStatus,
  ).toBeUndefined();
  writeFileSync(f.options.sessionFile, "better-auth.session_token=synthetic.fresh", {
    mode: 0o600,
  });
  await runUpdateApply({ ...f.options, resume: true });
  const posts = f.requests.filter((r) => r.url === "/api/admin/system/updates/apply");
  expect(posts).toHaveLength(2);
  // The same request again, under the refreshed session.
  expect({ ...posts[0], cookie: undefined }).toEqual({ ...posts[1], cookie: undefined });
  expect(posts.map((post) => post.cookie)).toEqual([
    "better-auth.session_token=synthetic.signed",
    "better-auth.session_token=synthetic.fresh",
  ]);
});
it("checks for a release through the admin panel's job and prints the apply command", async () => {
  const f = await fixture();
  const printed: string[] = [];
  await runUpdateCheck({
    apiOrigin: f.options.apiOrigin,
    sessionFile: f.options.sessionFile,
    allowLoopbackHttp: true,
    pollMs: 2,
    print: (line) => printed.push(line),
  });
  expect(f.posts()).toEqual(["/api/admin/system/updates/check"]);
  expect(printed).toEqual([
    `Checked release: ${f.checked.releaseId}`,
    `Manifest digest: ${f.checked.manifestDigest}`,
    "Running release: running",
    `Apply it: openmapx update apply --release-id ${f.checked.releaseId} --digest ${f.checked.manifestDigest} --session-file <file> --receipt <new private path>`,
  ]);
});
it("prints the checked release from a later API's status, with fields this release does not know", async () => {
  const f = await fixture("later-api");
  const printed: string[] = [];
  await runUpdateCheck({
    apiOrigin: f.options.apiOrigin,
    sessionFile: f.options.sessionFile,
    allowLoopbackHttp: true,
    pollMs: 2,
    print: (line) => printed.push(line),
  });
  expect(printed).toEqual([
    `Checked release: ${f.checked.releaseId}`,
    `Manifest digest: ${f.checked.manifestDigest}`,
    "Running release: running",
    `Apply it: openmapx update apply --release-id ${f.checked.releaseId} --digest ${f.checked.manifestDigest} --session-file <file> --receipt <new private path>`,
  ]);
});
it("still refuses a status whose fields it reads are malformed", async () => {
  const f = await fixture("malformed-digest");
  await expect(
    runUpdateCheck({
      apiOrigin: f.options.apiOrigin,
      sessionFile: f.options.sessionFile,
      allowLoopbackHttp: true,
      pollMs: 2,
      print: () => undefined,
    }),
  ).rejects.toThrow();
});
