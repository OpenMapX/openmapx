import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, assert, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import { runSystemUpdate } from "../src/lib/system-update";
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
  const backupId = randomUUID(),
    applyId = randomUUID();
  let origin = "",
    backupName = "",
    previewPosts = 0,
    applyPosts = 0,
    backupPosts = 0,
    polls = 0,
    finished = mode !== "timeout";
  let preview = services.buildPlatformConfigurationPreview({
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
    if (req.url === "/api/admin/system")
      return send({
        deployment: {
          dockerAvailable: true,
          composeRendered: true,
          hostControlConfigured: true,
          maintenanceReady: true,
        },
        images: [],
        release: {
          configuredSelector: "main",
          availableReleaseId: checked.releaseId,
          availableDigest: mode === "republished" ? "e".repeat(64) : checked.manifestDigest,
          ...(mode === "unknown"
            ? {}
            : {
                availableExtensionProtocols: { platform: "1.0", webPlatform: "2.0" },
                availableIncompatibleExtensions:
                  mode === "incompatible"
                    ? [
                        {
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
    if (req.method === "POST" && req.url === "/api/admin/services/backups") {
      backupPosts++;
      backupName = body.name;
      if (mode === "forbidden") return send({ error: "denied" }, 403);
      if (mode === "replay" && backupPosts === 1) return send({ error: "unknown" }, 503);
      return send({ ok: true, jobId: backupId });
    }
    if (req.url?.startsWith(`/api/admin/jobs/${backupId}`))
      return send(
        detail(backupId, "backup.operation.run", {
          backupId: mode === "wrong-backup" ? "different" : backupName,
        }),
      );
    if (req.url === "/api/admin/platform/configuration/preview") {
      previewPosts++;
      if (mode === "renew-session" && previewPosts === 1)
        return send({ error: "session expired" }, 401);
      preview = {
        ...preview,
        release: { releaseId: checked.releaseId, manifestDigest: checked.manifestDigest },
        affectedServiceIds: ["api", "data-manager", "ops-agent", "transitous-runner", "web"],
        oldOrigin: origin,
        newOrigin: origin,
      };
      if (mode === "wrong-origin")
        preview = { ...preview, newOrigin: "https://other.example.test" };
      if (mode === "changed")
        preview = {
          ...preview,
          configuration: { version: 1, backupRetentionDays: { source: "database", value: 14 } },
        };
      return send({
        preview,
        expiresAt: new Date(Date.now() + (mode === "expired" ? 1000 : 600000)).toISOString(),
      });
    }
    if (req.url === "/api/admin/platform/configuration/apply") {
      applyPosts++;
      if (mode === "lost-apply" && applyPosts === 1) return send({ error: "unknown" }, 503);
      return send({ ok: true, jobId: applyId }, 202);
    }
    if (req.url?.startsWith(`/api/admin/jobs/${applyId}`)) {
      polls++;
      if (mode === "restart" && polls < 3) return send({ error: "restarting" }, 503);
      const job = detail(applyId, "platform.apply", {
        configuration: {
          outcome: "committed",
          revisionId: `cfg1_${"a".repeat(43)}`,
          enabledServiceIds: ["api", "data-manager", "ops-agent", "transitous-runner", "web"],
          followUp: "complete",
          cleanupFailed: false,
          registryUpdateFailed: mode === "incomplete",
        },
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
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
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
    requests,
    counts: () => ({ backupPosts, previewPosts, applyPosts }),
    finish() {
      finished = true;
    },
  };
}
it("backs up then reviews and applies the exact checked release as the administrator session", async () => {
  const f = await fixture();
  await runSystemUpdate(f.options);
  expect(f.counts()).toEqual({ backupPosts: 1, previewPosts: 1, applyPosts: 1 });
  expect(f.requests.every((r) => r.cookie === "better-auth.session_token=synthetic.signed")).toBe(
    true,
  );
  expect(f.requests.filter((r) => r.method === "POST").map((r) => r.url)).toEqual([
    "/api/admin/services/backups",
    "/api/admin/platform/configuration/preview",
    "/api/admin/platform/configuration/apply",
  ]);
  expect(f.requests.find((r) => r.url.endsWith("/preview"))?.body.changes).toEqual({ version: 1 });
});
it("prints the extensions the checked release cannot run before it sends the preview, and continues", async () => {
  const f = await fixture("incompatible");
  const printed: string[] = [];
  await runSystemUpdate({
    ...f.options,
    print: (line) => {
      printed.push(line);
      if (f.counts().previewPosts > 0) throw Error("printed after the preview was sent");
    },
  });
  expect(printed).toEqual([
    "After this update, OpenMapX will disable 2 extensions that this release cannot run: maps, weather. Update or remove them first, or continue and update them once compatible versions exist.",
    "maps integration overlay needs webPlatform 1.0",
    "maps service tiles needs platform 1.0",
    "weather extension weather needs platform 1.3",
  ]);
  expect(f.counts()).toEqual({ backupPosts: 1, previewPosts: 1, applyPosts: 1 });
});
it("says a checked release without extension versions cannot be checked in advance", async () => {
  const f = await fixture("unknown");
  const printed: string[] = [];
  await runSystemUpdate({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([
    "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.",
  ]);
  expect(f.counts().applyPosts).toBe(1);
});
it("treats a checked release published again under the same id as unknown", async () => {
  const f = await fixture("republished");
  const printed: string[] = [];
  await runSystemUpdate({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([
    "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Extensions it cannot run are disabled after the update; nothing is deleted.",
  ]);
});
it("prints nothing about extensions when the checked release can run all of them", async () => {
  const f = await fixture();
  const printed: string[] = [];
  await runSystemUpdate({ ...f.options, print: (line) => printed.push(line) });
  expect(printed).toEqual([]);
});
it("skips all backup requests only when explicitly requested", async () => {
  const f = await fixture();
  await runSystemUpdate({ ...f.options, createBackup: false });
  expect(f.counts()).toEqual({ backupPosts: 0, previewPosts: 1, applyPosts: 1 });
  const receipt = new SystemUpdateReceiptStore(f.options.receipt).read();
  expect(receipt.createBackup).toBe(false);
  expect(receipt.steps.backup.body).toBeNull();
});
it.each([true, false])(
  "keeps the original backup choice on resume (backup=%s)",
  async (createBackup) => {
    const f = await fixture();
    await runSystemUpdate({ ...f.options, createBackup });
    const before = f.counts();
    await expect(
      runSystemUpdate({ ...f.options, resume: true, createBackup: !createBackup }),
    ).rejects.toThrow(/backup choice/);
    expect(f.counts()).toEqual(before);
    await runSystemUpdate({ ...f.options, resume: true, createBackup });
    expect(f.counts()).toEqual(before);
  },
);
it("still refuses active maintenance when the backup is skipped", async () => {
  const f = await fixture("active");
  await expect(runSystemUpdate({ ...f.options, createBackup: false })).rejects.toThrow();
  expect(f.counts()).toEqual({ backupPosts: 0, previewPosts: 0, applyPosts: 0 });
});
it.each(["active", "nonadmin", "forbidden", "wrong-backup", "changed", "wrong-origin", "expired"])(
  "stops safely on %s before apply",
  async (mode) => {
    const f = await fixture(mode);
    await expect(runSystemUpdate(f.options)).rejects.toThrow();
    expect(f.counts().applyPosts).toBe(0);
    if (mode === "forbidden") {
      expect(f.counts().backupPosts).toBe(1);
      expect(new SystemUpdateReceiptStore(f.options.receipt).read().steps.backup.finalStatus).toBe(
        403,
      );
      await expect(runSystemUpdate({ ...f.options, resume: true })).rejects.toThrow();
      expect(f.counts().backupPosts).toBe(1);
    }
  },
);
it("replays only an unknown POST with the same frozen key and body", async () => {
  const f = await fixture("replay");
  await runSystemUpdate(f.options);
  const posts = f.requests.filter((r) => r.url === "/api/admin/services/backups");
  expect(posts).toHaveLength(2);
  expect(posts[0]).toEqual(posts[1]);
});
it("observes the original job through API restarts", async () => {
  const f = await fixture("restart");
  await runSystemUpdate(f.options);
  expect(f.counts().applyPosts).toBe(1);
});
it("resumes an observation timeout without making another backup, preview or apply", async () => {
  const f = await fixture("timeout");
  await expect(runSystemUpdate(f.options)).rejects.toThrow(/resume|timed out/i);
  const before = f.counts();
  expect(before).toEqual({ backupPosts: 1, previewPosts: 1, applyPosts: 1 });
  f.finish();
  await runSystemUpdate({ ...f.options, resume: true, timeoutMs: 10000 });
  expect(f.counts()).toEqual(before);
});
it("replays an unknown apply acceptance with its original key and exact reviewed body", async () => {
  const f = await fixture("lost-apply");
  await runSystemUpdate(f.options);
  const posts = f.requests.filter((r) => r.url.endsWith("/apply"));
  expect(posts).toHaveLength(2);
  expect(posts[0]).toEqual(posts[1]);
  expect(f.counts().backupPosts).toBe(1);
});
it("does not claim success for a committed update with incomplete cleanup", async () => {
  const f = await fixture("incomplete");
  await expect(runSystemUpdate(f.options)).rejects.toThrow(/not confirmed complete/);
  expect(f.counts().applyPosts).toBe(1);
});

it("refreshes an expired session and resumes the same preview without another backup", async () => {
  const f = await fixture("renew-session");
  await expect(runSystemUpdate(f.options)).rejects.toThrow(/refresh.*session.*resume/i);
  expect(
    new SystemUpdateReceiptStore(f.options.receipt).read().steps.preview.finalStatus,
  ).toBeUndefined();
  writeFileSync(f.options.sessionFile, "better-auth.session_token=synthetic.fresh", {
    mode: 0o600,
  });
  await runSystemUpdate({ ...f.options, resume: true });
  const posts = f.requests.filter((r) => r.url.endsWith("/preview"));
  expect(posts).toHaveLength(2);
  // The same request again, under the refreshed session.
  expect({ ...posts[0], cookie: undefined }).toEqual({ ...posts[1], cookie: undefined });
  expect(posts.map((post) => post.cookie)).toEqual([
    "better-auth.session_token=synthetic.signed",
    "better-auth.session_token=synthetic.fresh",
  ]);
  expect(f.counts().backupPosts).toBe(1);
});
