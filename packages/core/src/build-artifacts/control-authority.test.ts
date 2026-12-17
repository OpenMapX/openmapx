import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hostDataCommandFingerprint } from "./data-update-records";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-control-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
});

import { opsOperationFingerprint } from "../ops/fingerprint";

it("renewal refuses an expired timed root after all original identity details were reclaimed", async () => {
  const c = await api();
  const { randomUUID } = await import("node:crypto");
  const { executionFingerprint } = await import("../ops/execution-identity");

  await c.provisionControlDirectories(root);
  const installation = c.openControlInstallation({
    infraDir: root,
    role: "host-cli",
    serviceIds: ["osrm"],
  });
  const operation = {
    tail: 1,
    maxDurationSeconds: 30,
    kind: "service.logs.follow" as const,
    serviceId: "osrm",
  };
  const hash = opsOperationFingerprint(operation);
  const expiredAt = Date.now() - 96 * 3600_000;
  const operationKey = `opk1_t1_${expiredAt.toString(16).padStart(14, "0")}_AAAAAAAAAAAAAAAAAAAAAA`;
  const currentDeadline = Date.now() + 60000;
  // The old implementation accepts this exact expired timed key with a freshly
  // normalized deadline, even with no historical receipt left to find.
  const execution = {
    executor: "host-cli" as const,
    principal: "host-cli" as const,
    executionId: randomUUID(),
    operationKey,
    operationFingerprint: hash,
    deadlineAt: currentDeadline,
    fingerprint: executionFingerprint({
      kind: operation.kind,
      operationFingerprint: hash,
      deadlineAt: currentDeadline,
    }),
  };
  try {
    await expect(
      c.retainAdmittedControlExecution(installation, {
        execution,
        operation,
        kind: operation.kind,
        admittedAt: currentDeadline - 60000,
        requestedDeadlineAt: expiredAt,
        serviceIds: ["osrm"],
      }),
    ).rejects.toThrow(/expired|expiry|deadline/i);
    expect(existsSync(join(root, `state/host-cli/control/executions/${operationKey}.json`))).toBe(
      false,
    );
  } finally {
    c.closeControlInstallation(installation);
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
async function api() {
  return import("./test-fixtures/control");
}
it("provisions each role's private records under its own state directory", async () => {
  const a = await api();
  a.provisionControlDirectories(root);
  a.provisionControlDirectories(root);
  for (const role of ["ops-agent", "data-manager", "host-cli"] as const)
    expect(existsSync(a.controlPrivateRoot(root, role))).toBe(true);
  expect(existsSync(join(root, "secrets"))).toBe(false);
});
it("lets data-manager admit a deadline-only child only from the host CLI token", async () => {
  const f = await deadlineFamily();
  try {
    const delegation = await f.grant();
    expect(f.admit(delegation)).toMatchObject({ operationKey: f.execution.operationKey });
    expect(() => f.c.inspectRemoteDelegation(f.dm, delegation, "ops-agent")).toThrow(/mismatch/);
    expect(() =>
      f.c.inspectRemoteDelegation(f.dm, { ...delegation, phase: "hardlinks" }, "ops-agent"),
    ).toThrow(/mismatch/);
  } finally {
    f.c.closeControlInstallation(f.dm);
    f.c.closeControlInstallation(f.agent);
  }
});
it("service manifests mount no control keys and data-manager mounts only its own private records", () => {
  const repo = join(import.meta.dirname, "../../../..");
  const agent = readFileSync(join(repo, "services/ops-agent/service.json"), "utf8");
  const dm = JSON.parse(readFileSync(join(repo, "services/data-manager/service.json"), "utf8"));
  for (const text of [agent, JSON.stringify(dm)])
    expect(text).not.toMatch(/control-private|control-[a-z-]+\.key|control-verifiers/);
  expect(dm.bindMounts).toContainEqual({
    source: "@infra:state/data-manager/control",
    target: "/var/lib/openmapx/control",
    readOnly: false,
  });
});
async function deadlineFamily() {
  const c = await api();
  const phase = await import("./test-fixtures/control");
  const { randomUUID } = await import("node:crypto");
  const { executionFingerprint } = await import("../ops/execution-identity");

  await c.provisionControlDirectories(root);
  const agent = c.openControlInstallation({
    infraDir: root,
    role: "host-cli",
    serviceIds: ["osrm"],
  });
  const dm = c.openControlInstallation({
    infraDir: root,
    role: "data-manager",
    serviceIds: ["osrm"],
  });
  const operation = { kind: "data.update" as const };
  const deadlineAt = Date.now() + 60000;
  const operationFingerprint = hostDataCommandFingerprint(operation);
  const execution = {
    executor: "host-cli" as const,
    principal: "host-cli" as const,
    executionId: randomUUID(),
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
  };
  const reservation = {
    version: 1 as const,
    phase: "osm" as const,
    ordinal: 0,
    kind: "download-osm",
    recipient: "data-manager" as const,
    serviceIds: ["osrm"],
    operationFingerprint: c.controlDigest({ kind: "download-osm", regionId: "europe/germany" }),
    execution: {
      executor: "data-manager" as const,
      principal: "host-cli" as const,
      executionId: randomUUID(),
      operationKey: c.controlChildOperationKey(execution.operationKey, "osm", 0),
    },
  };
  const authority = await c.retainAdmittedControlExecution(agent, {
    requestedDeadlineAt: execution.deadlineAt,
    execution,
    operation,
    kind: operation.kind,
    admittedAt: deadlineAt - 60000,
    serviceIds: ["osrm"],
    reservations: [reservation],
  });
  const grant = async () => {
    await phase.bindControlChildPhase(authority, reservation);
    return (await phase.issueControlChildPhase(authority, { phase: "osm", ordinal: 0 })).delegation;
  };
  const admit = (delegation: Awaited<ReturnType<typeof grant>>) =>
    c.inspectRemoteDelegation(dm, delegation, "host-cli").parent;
  return { c, agent, dm, authority, execution, grant, admit };
}
it("binds one same-slot identity across actual filesystem processes", async () => {
  const f = await deadlineFamily(),
    { build } = await import("esbuild"),
    { spawn } = await import("node:child_process"),
    { createInterface } = await import("node:readline"),
    bundle = join(root, "phase-process.mjs");
  try {
    await build({
      entryPoints: [join(import.meta.dirname, "test-fixtures/child-phase-process.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      outfile: bundle,
    });
    const run = async () => {
      const process = spawn(globalThis.process.execPath, [bundle], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      process.stderr.on("data", (chunk) => (stderr += String(chunk)));
      const lines = createInterface({ input: process.stdout }),
        next = lines[Symbol.asyncIterator]().next(),
        exited = new Promise<void>((resolve) => process.once("close", () => resolve()));
      process.stdin.end(`${JSON.stringify({ root: root, execution: f.execution })}\n`);
      const result = await next;
      await exited;
      lines.close();
      if (result.done) throw Error(`Phase process exited without evidence: ${stderr}`);
      return JSON.parse(result.value) as {
        ok: boolean;
        child?: Awaited<ReturnType<typeof f.c.bindControlChildPhase>>;
        error?: string;
      };
    };
    const results = await Promise.all([run(), run()]);
    expect(results.some((result) => result.ok)).toBe(true);
    const bound = await f.c.lookupControlChildPhase(f.authority, {
      phase: "osm",
      ordinal: 0,
    });
    expect(bound).not.toBeNull();
    for (const result of results)
      if (result.ok) expect(result.child).toEqual(bound);
      else {
        // A peer can replace the row even during the optimistic read's retry.
        // Never accept a generic unsafe-file refusal as evidence of contention.
        expect(result.error).toMatch(/busy|writer|^Error: Regular file changed during read$/);
      }
    expect(await f.c.bindControlChildPhase(f.authority, { phase: "osm", ordinal: 0 })).toEqual(
      bound,
    );
  } finally {
    f.c.closeControlInstallation(f.dm);
    f.c.closeControlInstallation(f.agent);
  }
}, 30000);
it("terminal deadline-only parent cannot mint an unattempted child", async () => {
  const f = await deadlineFamily();
  try {
    await f.c.retainControlEffectReceipt(f.authority, {
      outcome: "failed_without_effect",
      publication: "not_started",
      receipt: { kind: "not-started" },
    });
    await expect(f.grant()).rejects.toThrow(/terminal|settled|forward/);
  } finally {
    f.c.closeControlInstallation(f.dm);
    f.c.closeControlInstallation(f.agent);
  }
});
it.each([false, true])(
  "canceled deadline-only parent returns its attempts and mints no more (attempted: %s)",
  async (attempted) => {
    const f = await deadlineFamily();
    try {
      if (attempted) await f.grant();
      // The parent cancels the returned children over data-manager's route.
      const children = await f.c.cancelControlExecution(f.authority);
      expect(children).toHaveLength(attempted ? 1 : 0);
      await expect(f.grant()).rejects.toThrow(/cancel|forward|observation/);
      await expect(f.c.beginControlEffect(f.authority)).rejects.toThrow(/cancel|forward/);
    } finally {
      f.c.closeControlInstallation(f.dm);
      f.c.closeControlInstallation(f.agent);
    }
  },
);

it("expired exact deadline-only adoption stays observable without renewing one-use work", async () => {
  const f = await deadlineFamily();
  const { vi } = await import("vitest");
  try {
    const delegation = await f.grant();
    const admitted = f.admit(delegation);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(f.execution.deadlineAt + 96 * 60 * 60 * 1000);
    try {
      expect(f.admit(delegation)).toEqual(admitted);
      await expect(f.grant()).rejects.toThrow(/Expired|observation/);
      expect(
        existsSync(
          join(root, `state/host-cli/control/executions/${f.execution.operationKey}.json`),
        ),
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  } finally {
    f.c.closeControlInstallation(f.dm);
    f.c.closeControlInstallation(f.agent);
  }
});
