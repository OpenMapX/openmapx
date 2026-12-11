import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, assert, describe, expect, it } from "vitest";
import { registerSystemCommands } from "../src/commands/system";
import { runSystemConverge } from "../src/lib/system-update";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** The administrative API as the converge command sees it, ending the job as `job` says. */
async function api(job: { status: "succeeded" | "failed"; result: unknown; error?: string }) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-converge-client-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const sessionFile = join(root, "session");
  writeFileSync(sessionFile, "better-auth.session_token=synthetic.signed", { mode: 0o600 });
  const jobId = randomUUID();
  const posts: Array<{ url: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const { method, url } = req;
    assert.isDefined(url);
    res.setHeader("content-type", "application/json");
    const send = (value: unknown, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    if (url === "/api/me")
      return send({
        user: {
          id: "admin",
          name: "Admin",
          email: "admin@example.test",
          emailVerified: true,
          image: null,
          role: "admin",
        },
        session: { expiresAt: new Date(Date.now() + 3600000).toISOString() },
      });
    if (method === "POST" && url === "/api/admin/system/converge") {
      posts.push({ url, body: raw ? JSON.parse(raw) : undefined });
      return send({ ok: true, jobId });
    }
    if (url.startsWith(`/api/admin/jobs/${jobId}`))
      return send({
        id: jobId,
        type: "system.converge",
        payload: { actorId: "admin" },
        error: job.error ?? null,
        progress: 100,
        createdBy: "admin",
        actorLabel: "Admin",
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: new Date().toISOString(),
        cancelable: false,
        source: "application",
        initiator: null,
        status: job.status,
        result: job.result,
        logs: [],
        stages: [],
      });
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
    jobId,
    posts,
    options: { apiOrigin: origin, sessionFile, allowLoopbackHttp: true, pollMs: 2 },
  };
}

describe("openmapx system converge", () => {
  it("starts the converge job through the administrative API and prints what it recreated", async () => {
    const f = await api({
      status: "succeeded",
      result: { converged: ["api", "martin"], links: "applied" },
    });
    const printed: string[] = [];
    const result = await runSystemConverge({ ...f.options, print: (line) => printed.push(line) });
    expect(result.jobId).toBe(f.jobId);
    expect(f.posts).toEqual([{ url: "/api/admin/system/converge", body: {} }]);
    expect(printed).toEqual([
      "Recreated the drifted services: api, martin",
      "Applied the data links the last update still owed.",
    ]);
  });

  it("says so when nothing was drifted", async () => {
    const f = await api({ status: "succeeded", result: { converged: [] } });
    const printed: string[] = [];
    await runSystemConverge({ ...f.options, print: (line) => printed.push(line) });
    expect(printed).toEqual(["No service had drifted; nothing was recreated."]);
  });

  it("reads a result whose fields a later release changed as nothing recreated", async () => {
    const f = await api({ status: "succeeded", result: { converged: "all", extra: true } });
    const printed: string[] = [];
    await runSystemConverge({ ...f.options, print: (line) => printed.push(line) });
    expect(printed).toEqual(["No service had drifted; nothing was recreated."]);
  });

  it("names what it deferred and left alone, and does not claim nothing drifted", async () => {
    const f = await api({
      status: "succeeded",
      result: {
        converged: ["martin"],
        deferred: [{ id: "data-manager", reason: "coordinator" }],
        leftAlone: [
          { id: "pelias", reason: "no-container" },
          { id: "valhalla", reason: "stopped" },
          { id: "api", reason: "not-running" },
          { id: "osrm", reason: "unread" },
          { id: "photon", reason: "a-later-reason" },
          { id: 7, reason: "stopped" },
        ],
      },
    });
    const printed: string[] = [];
    const result = await runSystemConverge({ ...f.options, print: (line) => printed.push(line) });
    expect(printed).toEqual([
      "Recreated the drifted services: martin",
      "Deferred, data-manager: recreated by a later converge, once no other service drifts",
      "Run `openmapx system converge` again to recreate it.",
      "Left alone, pelias: not started, because it has no container",
      "Left alone, valhalla: not started, because its container is stopped",
      "Left alone, api: not recreated, because it is replaced only while its container runs",
      "Left alone, osrm: not recreated, because its drift could not be read",
      "Left alone, photon: a-later-reason",
    ]);
    expect(result.leftAlone).toHaveLength(5);
  });

  it("says no drifted service was recreated when every drifted service was left alone", async () => {
    const f = await api({
      status: "succeeded",
      result: { converged: [], leftAlone: [{ id: "valhalla", reason: "stopped" }] },
    });
    const printed: string[] = [];
    await runSystemConverge({ ...f.options, print: (line) => printed.push(line) });
    expect(printed).toEqual([
      "No drifted service was recreated.",
      "Left alone, valhalla: not started, because its container is stopped",
    ]);
  });

  it("says when whether the owed data links are applied could not be read", async () => {
    const f = await api({ status: "succeeded", result: { converged: [], links: "unknown" } });
    const printed: string[] = [];
    await runSystemConverge({ ...f.options, print: (line) => printed.push(line) });
    expect(printed).toContain(
      "Whether the last update's data links are applied could not be read; see the job log.",
    );
  });

  it("fails with the job's error, pointing to Activity before converging again", async () => {
    const f = await api({
      status: "failed",
      result: { converged: [], links: "failed" },
      error: "The update's data links could not be applied",
    });
    const failure = await runSystemConverge(f.options).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("The update's data links could not be applied");
    expect((failure as Error).message).toContain("inspect Activity before converging again");
    expect((failure as Error).message).not.toContain("another update");
  });

  it("is the command the owed-links notice names", () => {
    const program = new Command();
    registerSystemCommands(program);
    const system = program.commands.find((command) => command.name() === "system");
    expect(system?.commands.map((command) => command.name())).toEqual(["converge", "diagnostics"]);
    const notice = readFileSync(
      join(import.meta.dirname, "../src/lib/host-release-attempt.ts"),
      "utf8",
    );
    expect(notice).toContain("openmapx system converge");
  });
});
