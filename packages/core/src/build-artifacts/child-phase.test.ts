import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createControlRootOperationKey } from "../ops/control-root-key";
import {
  type ExecutionRef,
  executionFingerprint,
  normalizeExecutionAdmission,
} from "../ops/execution-identity";
import { opsOperationFingerprint } from "../ops/fingerprint";
import {
  inspectControlChildPublication,
  validateControlChildReservations,
} from "./execution-record";
import * as control from "./index";
import { installationState } from "./private-records";

afterEach(() => vi.restoreAllMocks());
/** The leases the agent's store holds for the installation at `root`. */
function heldLeases(root: string) {
  return control
    .openLeaseStore({ directory: control.leaseStoreDirectory(root), purpose: "test" })
    .list();
}
it("admits a fixed phase late in the original root's budget without a new root", async () => {
  const root = mkdtempSync(join(tmpdir(), "omx-late-phase-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await control.provisionControlDirectories(root);
  const agent = control.openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: ["motis"],
  });
  const admittedAt = Date.now(),
    deadlineAt = admittedAt + 10 * 60000 + 30000;
  const operation = {
      kind: "service.start" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    },
    operationFingerprint = opsOperationFingerprint(operation);
  const owner: ExecutionRef = {
    executor: "ops-agent",
    principal: "api",
    executionId: `job1_${randomUUID().replaceAll("-", "")}`,
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
  };
  const body = {
    kind: "service.start" as const,
    serviceId: "motis",
    expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
  };
  const child: ExecutionRef = {
    executor: "host-cli",
    principal: "api",
    executionId: randomUUID(),
    operationKey: control.controlChildOperationKey(owner.operationKey, "lifecycle", 0),
    operationFingerprint: opsOperationFingerprint(body),
    deadlineAt: admittedAt + 10 * 60000,
    fingerprint: executionFingerprint({
      kind: body.kind,
      operationFingerprint: opsOperationFingerprint(body),
      deadlineAt: admittedAt + 10 * 60000,
      parent: control.retainedControlParent(owner),
    }),
  };
  const reservation: control.ControlChildReservation = {
    version: 1,
    phase: "lifecycle",
    ordinal: 0,
    kind: body.kind,
    recipient: "fixed-cli",
    serviceIds: ["motis"],
    operationFingerprint: child.operationFingerprint,
    execution: {
      executor: child.executor,
      principal: child.principal,
      executionId: child.executionId,
      operationKey: child.operationKey,
    },
  };
  const authority = await control.retainAdmittedControlExecution(agent, {
    execution: owner,
    kind: operation.kind,
    operation,
    admittedAt,
    requestedDeadlineAt: deadlineAt,
    serviceIds: ["motis"],
    reservations: [reservation],
  });
  const lease = await control.acquireArtifactTargetLease({
    serviceIds: ["motis"],
    owner: authority,
  });
  try {
    const admission = () =>
      JSON.parse(readFileSync(executionFile(root, owner.operationKey), "utf8")).admission;
    const original = admission();
    const held = heldLeases(root);
    const late = admittedAt + 5 * 60000;
    vi.spyOn(Date, "now").mockReturnValue(late);
    const normalized = normalizeExecutionAdmission({
      kind: body.kind,
      operationKey: child.operationKey,
      operationFingerprint: child.operationFingerprint,
      admittedAt: late,
      requestedDeadlineAt: deadlineAt,
      parent: await control.verifiedRetainedControlParent(agent, owner),
    });
    const bound = await control.bindControlChildPhase(authority, {
      phase: "lifecycle",
      ordinal: 0,
    });
    expect(bound.execution).toEqual({
      ...child,
      deadlineAt: normalized.deadlineAt,
      fingerprint: normalized.fingerprint,
    });
    const childKey = await spawnIntent(authority, bound);
    const issued = await control.issueControlChildPhase(authority, {
      phase: "lifecycle",
      ordinal: 0,
      childKey,
      lease,
    });
    expect(issued.channel).toBe("delegation");
    await control.consumeControlChildDispatch(issued.dispatchTicket);
    await expect(control.consumeControlChildDispatch(issued.dispatchTicket)).rejects.toThrow(
      /consumed/,
    );
    // The admission is never rewritten; only the row's progress records the child.
    expect(admission()).toEqual(original);
    expect(heldLeases(root).map((value) => value.leaseId)).toEqual(
      held.map((value) => value.leaseId),
    );
    expect(await control.cancelControlExecution(authority)).toEqual([bound.execution]);
    await expect(
      control.issueControlChildPhase(authority, {
        phase: "lifecycle",
        ordinal: 0,
        childKey,
        lease,
      }),
    ).rejects.toThrow();
  } finally {
    control.closeArtifactTargetLeaseHandle(lease);
    control.closeControlInstallation(agent);
    rmSync(root, { recursive: true, force: true });
  }
});

/** The first child reservation of an admission input, failing the test when it has none. */
function firstReservation(input: { reservations?: readonly control.ControlChildReservation[] }) {
  const [reservation] = input.reservations ?? [];
  assert.isDefined(reservation);
  return reservation;
}

/** The file holding the execution row of `operationKey`, which the agent keeps beside its journal. */
function executionFile(root: string, operationKey: string) {
  return join(root, "state/ops-agent/control/executions", `${operationKey}.json`);
}

/** Records the spawn of the fixed CLI child `bound`, as the agent does before issuing it. */
async function spawnIntent(
  authority: control.ExecutionHandle,
  bound: control.ControlPlannedChild,
): Promise<string> {
  const childKey = randomUUID(),
    operation = {
      kind: "service.start" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    };
  await control.retainFixedCliSpawnIntent(authority, {
    childKey,
    execution: bound.execution,
    operation,
    args: control.fixedCliArguments(operation),
  });
  return childKey;
}

/** An agent build with two fixed-CLI build phases reserved at admission. */
async function fixture(exact = false, services = ["motis", "motis-staging"]) {
  const root = mkdtempSync(join(tmpdir(), "omx-phase-state-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await control.provisionControlDirectories(root);
  const dm = control.openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: services,
  });
  const admittedAt = Date.now(),
    deadlineAt = admittedAt + 10 * 60000 + 30000,
    operation = {
      kind: "service.start" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    };
  const operationFingerprint = opsOperationFingerprint(operation);
  const execution: ExecutionRef = {
    executor: "ops-agent",
    principal: "api",
    executionId: `job1_${randomUUID().replaceAll("-", "")}`,
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
  };
  const phases = [
    {
      phase: "lifecycle" as const,
      body: {
        kind: "service.start" as const,
        serviceId: "motis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
    },
    {
      phase: "lifecycle" as const,
      body: {
        kind: "service.start" as const,
        serviceId: "motis",
        expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
      },
    },
  ];
  const reservations: control.ControlChildReservation[] = phases.map(({ phase, body }, index) => ({
    version: 1,
    phase,
    ordinal: index,
    kind: body.kind,
    recipient: "fixed-cli",
    serviceIds: [services[index] ?? "motis"],
    operationFingerprint: opsOperationFingerprint(body),
    execution: {
      executor: "host-cli",
      principal: "api",
      executionId: randomUUID(),
      operationKey: control.controlChildOperationKey(execution.operationKey, phase, index),
    },
  }));
  const plan = exact
    ? reservations.map(({ version: _v, operationFingerprint: body, ...slot }) => ({
        ...slot,
        recipient: "fixed-cli" as const,
        execution: {
          ...slot.execution,
          operationFingerprint: body,
          deadlineAt: admittedAt + 10 * 60000,
          fingerprint: executionFingerprint({
            kind: slot.kind,
            operationFingerprint: body,
            deadlineAt: admittedAt + 10 * 60000,
            parent: control.retainedControlParent(execution),
          }),
        },
      }))
    : [];
  const input = {
    execution,
    kind: operation.kind,
    operation,
    admittedAt,
    requestedDeadlineAt: deadlineAt,
    serviceIds: services,
    plan,
    ...(exact ? {} : { reservations }),
  };
  const authority = await control.retainAdmittedControlExecution(dm, input);
  const cell = executionFile(root, execution.operationKey);
  return {
    root,
    dm,
    execution,
    input,
    authority,
    cell,
    close: () => {
      control.closeControlInstallation(dm);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
it("refuses a release helper reservation at admission and never binds one", async () => {
  const f = await fixture();
  try {
    const [slot] = f.authority.reservations;
    assert.isDefined(slot);
    expect(() =>
      validateControlChildReservations({
        role: "ops-agent",
        kind: f.input.kind,
        execution: f.execution,
        serviceIds: f.input.serviceIds,
        plan: [],
        reservations: [{ ...slot, recipient: "release-helper" }],
      }),
    ).toThrow("Unauthorized finite control edge");
    // A reservation that names one anyway is still never bound: the child lives in the lease store only.
    (slot as { recipient: string }).recipient = "release-helper";
    await expect(
      control.bindControlChildPhase(f.authority, { phase: slot.phase, ordinal: slot.ordinal }),
    ).rejects.toThrow("A release helper child is never bound");
  } finally {
    f.close();
  }
});
it("returns the original binding after cancel/expiry and cannot bind another phase", async () => {
  const f = await fixture();
  try {
    const phase = { phase: "lifecycle" as const, ordinal: 0 };
    const first = await control.bindControlChildPhase(f.authority, phase);
    await control.cancelControlExecution(f.authority);
    vi.spyOn(Date, "now").mockReturnValue(f.execution.deadlineAt + 1);
    expect(await control.bindControlChildPhase(f.authority, phase)).toEqual(first);
    await expect(
      control.bindControlChildPhase(f.authority, { phase: "lifecycle", ordinal: 1 }),
    ).rejects.toThrow(/fenced|clock|expir|elapsed/i);
    expect(await control.lookupControlChildPhase(f.authority, phase)).toEqual(first);
  } finally {
    f.close();
  }
});
it("observes one same-slot binding under concurrent binds", async () => {
  const f = await fixture();
  try {
    const phase = { phase: "lifecycle" as const, ordinal: 0 };
    const results = await Promise.all([
      control.bindControlChildPhase(f.authority, phase),
      control.bindControlChildPhase(f.authority, phase),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(await control.lookupControlChildPhase(f.authority, phase)).toEqual(results[0]);
  } finally {
    f.close();
  }
});
it("records a child's evidence on its cell before the binding, and its grant carries it", async () => {
  const f = await fixture(),
    lease = await control.acquireArtifactTargetLease({
      serviceIds: ["motis", "motis-staging"],
      owner: f.authority,
    });
  try {
    const first = { phase: "lifecycle" as const, ordinal: 0 },
      second = { phase: "lifecycle" as const, ordinal: 1 },
      evidence = { candidate: { id: "a" } };
    await control.retainControlChildEvidence(f.authority, first, evidence);
    await control.retainControlChildEvidence(f.authority, first, structuredClone(evidence));
    await expect(
      control.retainControlChildEvidence(f.authority, first, { candidate: { id: "b" } }),
    ).rejects.toThrow("Original child evidence changed");
    expect((await inspectControlChildPublication(f.authority, first)).evidence).toEqual(evidence);
    expect(JSON.parse(readFileSync(f.cell, "utf8")).progress.children[0].evidence).toEqual(
      evidence,
    );

    const bound = await control.bindControlChildPhase(f.authority, first);
    const issued = await control.issueControlChildPhase(f.authority, {
      ...first,
      childKey: await spawnIntent(f.authority, bound),
      lease,
    });
    const grant = heldLeases(f.root)
      .flatMap((held) => held.children)
      .find((child) => child.key === issued.delegation.childKey);
    expect(grant?.evidence).toEqual(evidence);

    // Evidence is recorded before the binding, never added to a bound child.
    await control.bindControlChildPhase(f.authority, second);
    await expect(control.retainControlChildEvidence(f.authority, second, evidence)).rejects.toThrow(
      "A bound child's evidence cannot be added",
    );
  } finally {
    f.close();
  }
});
it("keeps an exact admission's row when a duplicate supplies empty reservations", async () => {
  const f = await fixture(true);
  try {
    const path = f.cell,
      original = readFileSync(path);
    const repeated = await control.retainAdmittedControlExecution(f.dm, {
      ...f.input,
      reservations: [],
    });
    expect(repeated.execution).toEqual(f.execution);
    expect(readFileSync(path)).toEqual(original);
  } finally {
    f.close();
  }
});

import { AnchoredDirectory } from "./filesystem";

it.each(["reference"] as const)(
  "retains the exact phase and refuses another dispatch after a crash at %s",
  async (point) => {
    const f = await fixture(),
      lease = await control.acquireArtifactTargetLease({
        serviceIds: ["motis", "motis-staging"],
        owner: f.authority,
      });
    let fired = false;
    try {
      const phase = { phase: "lifecycle" as const, ordinal: 0 },
        bound = await control.bindControlChildPhase(f.authority, phase),
        childKey = await spawnIntent(f.authority, bound),
        original = AnchoredDirectory.prototype.write;
      const fault = vi.spyOn(AnchoredDirectory.prototype, "write").mockImplementation(function (
        this: AnchoredDirectory,
        ...args: Parameters<AnchoredDirectory["write"]>
      ) {
        const [name, bytes] = args,
          text = String(bytes),
          path = this.path;
        const selected =
          !fired &&
          point === "reference" &&
          path.endsWith("/executions") &&
          name.startsWith(f.execution.operationKey) &&
          text.includes('"delegation":{');
        const value = Reflect.apply(original, this, args);
        if (selected) {
          fired = true;
          throw Error(`Synthetic crash after ${point}`);
        }
        return value;
      });
      await expect(
        control.issueControlChildPhase(f.authority, {
          ...phase,
          childKey,
          lease,
        }),
      ).rejects.toThrow();
      fault.mockRestore();
      expect(fired).toBe(true);
      // An ambiguous indexed write is recovery-required; a fully indexed reference
      // is readable but never issues another nominal ticket or mutation.
      try {
        expect((await control.lookupControlChildPhase(f.authority, phase))?.execution).toEqual(
          bound.execution,
        );
      } catch (error) {
        expect(String(error)).toMatch(/retained|record|changed|identity/i);
      }
      await expect(
        control.issueControlChildPhase(f.authority, {
          ...phase,
          childKey,
          lease,
        }),
      ).rejects.toThrow();
      try {
        expect(await control.cancelControlExecution(f.authority)).toContainEqual(bound.execution);
      } catch {
        /* Torn private/shared publication is itself a closed recovery fence. */
      }
      await expect(control.assertControlExecutionForward(f.authority)).rejects.toThrow();
      expect(heldLeases(f.root).map((value) => value.leaseId)).toEqual([lease.leaseId]);
      await expect(control.releaseArtifactTargetLease(lease)).rejects.toThrow();
    } finally {
      vi.restoreAllMocks();
      control.closeArtifactTargetLeaseHandle(lease);
      f.close();
    }
  },
);

it.each(["body", "phase", "ordinal", "target", "recipient"] as const)(
  "rejects changed reserved %s before any binding or grant",
  async (field) => {
    const f = await fixture();
    try {
      const reservations = structuredClone(f.input.reservations ?? []),
        slot = reservations[0];
      if (!slot) throw Error("Fixture reservation missing");
      if (field === "body") slot.operationFingerprint = "f".repeat(64);
      if (field === "phase") slot.phase = "data-link";
      if (field === "ordinal") slot.ordinal = 1;
      if (field === "target") slot.serviceIds = ["motis-staging"];
      if (field === "recipient") slot.recipient = "data-manager";
      const original = readFileSync(f.cell);
      await expect(
        control.retainAdmittedControlExecution(f.dm, { ...f.input, reservations }),
      ).rejects.toThrow();
      expect(
        await control.lookupControlChildPhase(f.authority, {
          phase: "lifecycle",
          ordinal: 0,
        }),
      ).toBeNull();
      expect(readFileSync(f.cell)).toEqual(original);
    } finally {
      f.close();
    }
  },
);
it.each(["changed", "missing"] as const)(
  "rejects a %s execution row rather than binding a new identity",
  async (field) => {
    const f = await fixture();
    try {
      if (field === "missing") rmSync(f.cell);
      else {
        const raw = JSON.parse(readFileSync(f.cell, "utf8"));
        raw.admission.serviceIds = ["motis"];
        writeFileSync(f.cell, JSON.stringify(raw));
      }
      await expect(
        control.bindControlChildPhase(f.authority, { phase: "lifecycle", ordinal: 0 }),
      ).rejects.toThrow();
    } finally {
      f.close();
    }
  },
);
it("rechecks durable cancellation inside publication after the outside identity read", async () => {
  const f = await fixture(),
    lease = await control.acquireArtifactTargetLease({
      serviceIds: ["motis", "motis-staging"],
      owner: f.authority,
    });
  let fired = false;
  try {
    const phase = { phase: "lifecycle" as const, ordinal: 0 };
    const childKey = await spawnIntent(
      f.authority,
      await control.bindControlChildPhase(f.authority, phase),
    );
    // Cancel right after delegation read the lease from the store.
    const leases = installationState(f.dm).leases,
      read = leases.read.bind(leases);
    vi.spyOn(leases, "read").mockImplementation(async (leaseId) => {
      const value = await read(leaseId);
      if (!fired) {
        fired = true;
        await control.cancelControlExecution(f.authority);
      }
      return value;
    });
    await expect(
      control.issueControlChildPhase(f.authority, {
        ...phase,
        childKey,
        lease,
      }),
    ).rejects.toThrow(/fenced|cancel/i);
    expect(fired).toBe(true);
    expect((await inspectControlChildPublication(f.authority, phase)).publication.state).toBe(
      "unissued",
    );
    expect(await control.cancelControlExecution(f.authority)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    control.closeArtifactTargetLeaseHandle(lease);
    f.close();
  }
});
it("binds one same-slot identity across actual filesystem processes", async () => {
  const f = await fixture(),
    { build } = await import("esbuild"),
    { spawn } = await import("node:child_process"),
    { createInterface } = await import("node:readline"),
    bundle = join(f.root, "phase-process.mjs");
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
      process.stdin.end(`${JSON.stringify({ root: f.root, execution: f.execution })}\n`);
      const result = await next;
      await exited;
      lines.close();
      if (result.done) throw Error(`Phase process exited without evidence: ${stderr}`);
      return JSON.parse(result.value) as {
        ok: boolean;
        child?: control.ControlPlannedChild;
        error?: string;
      };
    };
    const results = await Promise.all([run(), run()]);
    expect(results.some((result) => result.ok)).toBe(true);
    const bound = await control.lookupControlChildPhase(f.authority, {
      phase: "lifecycle",
      ordinal: 0,
    });
    expect(bound).not.toBeNull();
    for (const result of results)
      if (result.ok) expect(result.child).toEqual(bound);
      else {
        // A peer can replace the row during an optimistic read before the
        // writer guard. The fresh bind below must recover the exact winner.
        expect(result.error).toMatch(/busy|writer|^Error: Regular file changed during read$/);
      }
    expect(
      await control.bindControlChildPhase(f.authority, { phase: "lifecycle", ordinal: 0 }),
    ).toEqual(bound);
  } finally {
    f.close();
  }
}, 30000);
it("refuses a prospective phase plan above the combined64 slots before exposure", async () => {
  const f = await fixture();
  try {
    const reservations = Array.from({ length: 65 }, (_, ordinal) => ({
      ...firstReservation(f.input),
      ordinal,
      execution: {
        ...firstReservation(f.input).execution,
        operationKey: control.controlChildOperationKey(
          f.execution.operationKey,
          "lifecycle",
          Math.min(ordinal, 63),
        ),
      },
    }));
    await expect(
      control.retainAdmittedControlExecution(f.dm, { ...f.input, reservations }),
    ).rejects.toThrow();
    expect(
      await control.lookupControlChildPhase(f.authority, {
        phase: "lifecycle",
        ordinal: 0,
      }),
    ).toBeNull();
  } finally {
    f.close();
  }
});

it("refuses an execution row above its capacity before writing it", async () => {
  const services = Array.from(
      { length: 256 },
      (_, n) => `svc-${String(n).padStart(3, "0")}-${"a".repeat(40)}`,
    ),
    f = await fixture(false, services);
  try {
    const deadlineAt = f.execution.deadlineAt,
      execution = {
        ...f.execution,
        executionId: `job1_${randomUUID().replaceAll("-", "")}`,
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: randomBytes(16),
        }),
      },
      base = firstReservation(f.input),
      reservations = Array.from({ length: 64 }, (_, ordinal) => ({
        ...base,
        ordinal,
        serviceIds: [...services].sort(),
        execution: {
          ...base.execution,
          executionId: randomUUID(),
          operationKey: control.controlChildOperationKey(
            execution.operationKey,
            "lifecycle",
            ordinal,
          ),
        },
      }));
    await expect(
      control.retainAdmittedControlExecution(f.dm, {
        ...f.input,
        execution,
        reservations,
        serviceIds: services,
      }),
    ).rejects.toThrow(/Execution row capacity/);
    expect(
      (await import("node:fs")).existsSync(executionFile(f.root, execution.operationKey)),
    ).toBe(false);
  } finally {
    f.close();
  }
}, 30000);

async function deadlineFixture(
  operation: import("../ops/contract").OpsOperation = { kind: "data.downloadFonts" },
) {
  const root = mkdtempSync(join(tmpdir(), "omx-fixed-phase-ancestry-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await control.provisionControlDirectories(root);
  const services = ["data-manager"],
    agent = control.openControlInstallation({
      infraDir: root,
      role: "ops-agent",
      serviceIds: services,
    }),
    dm = control.openControlInstallation({
      infraDir: root,
      role: "data-manager",
      serviceIds: services,
    }),
    operationFingerprint = opsOperationFingerprint(operation),
    deadlineAt = Date.now() + 60000,
    execution: ExecutionRef = {
      executor: "ops-agent",
      principal: "api",
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint,
      deadlineAt,
      fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
    },
    plan = control.planFixedSingleDataCommand(execution, operation, services),
    authority = await control.retainAdmittedControlExecution(agent, {
      execution,
      kind: operation.kind,
      operation,
      admittedAt: Date.now(),
      requestedDeadlineAt: deadlineAt,
      serviceIds: services,
      reservations: [plan.rootReservation],
    });
  control.retainFixedSingleDataPlan(authority, plan);
  const bound = await control.bindControlChildPhase(authority, plan.rootReservation),
    args = control.fixedCliArguments(operation);
  await control.retainFixedCliSpawnIntent(authority, {
    childKey: plan.delegationId,
    execution: bound.execution,
    operation,
    args,
    reservations: plan.cliReservations,
  });
  const issued = await control.issueControlChildPhase(authority, {
    ...plan.rootReservation,
    childKey: plan.delegationId,
  });
  await control.consumeControlChildDispatch(issued.dispatchTicket);
  const cli = control.openFixedChildInstallation({
      infraDir: root,
      child: { leaseId: null, childKey: issued.delegation.childKey },
    }),
    intent = control.readFixedCliSpawnIntent(cli, bound.execution, args),
    parent = await control.verifiedRetainedControlParent(cli, intent.parent),
    cliAuthority = await control.retainAdmittedControlExecution(cli, {
      execution: bound.execution,
      kind: operation.kind,
      operation,
      admittedAt: intent.admittedAt,
      requestedDeadlineAt: bound.execution.deadlineAt,
      parent,
      serviceIds: intent.serviceIds,
      reservations: intent.reservations,
    });
  await control.beginFixedCliExecution(cli, bound.execution);
  return {
    root,
    agent,
    dm,
    cli,
    authority,
    execution,
    cliAuthority,
    cliExecution: bound.execution,
    slot: firstReservation({ reservations: plan.cliReservations }),
    close() {
      control.closeControlInstallation(cli);
      control.closeControlInstallation(dm);
      control.closeControlInstallation(agent);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
it.each(["cancel-first", "grant-first"] as const)(
  "keeps fixed CLI deadline-only descendant publication ordered with ancestor cancellation (%s)",
  async (order) => {
    const f = await deadlineFixture();
    let fired = false;
    try {
      const bound = await control.bindControlChildPhase(f.cliAuthority, f.slot);
      expect(heldLeases(f.root)).toEqual([]);
      if (order === "cancel-first") {
        // Cancel the ancestor when the child first reads it.
        const rows = installationState(f.cli).rows,
          read = rows.read.bind(rows);
        vi.spyOn(rows, "read").mockImplementation(async (key) => {
          if (!fired && key === f.execution.operationKey) {
            fired = true;
            await control.cancelControlExecution(f.authority);
          }
          return read(key);
        });
        await expect(
          control.issueControlChildPhase(f.cliAuthority, {
            ...f.slot,
          }),
        ).rejects.toThrow(/cancel|fenced/i);
        expect(fired).toBe(true);
        expect(
          (await inspectControlChildPublication(f.cliAuthority, f.slot)).publication.state,
        ).toBe("unissued");
        expect(await control.cancelControlExecution(f.cliAuthority)).toEqual([]);
      } else {
        const issued = await control.issueControlChildPhase(f.cliAuthority, {
          ...f.slot,
        });
        await control.cancelControlExecution(f.authority);
        expect(await control.cancelControlExecution(f.cliAuthority)).toEqual([bound.execution]);
        await expect(control.consumeControlChildDispatch(issued.dispatchTicket)).rejects.toThrow(
          /cancel|fenced/i,
        );
        expect(
          (await control.lookupControlChildPhaseAttempt(f.cliAuthority, f.slot))?.execution,
        ).toEqual(bound.execution);
      }
    } finally {
      vi.restoreAllMocks();
      f.close();
    }
  },
  30000,
);

it.each(["Pull", "Ingest", "Extract"] as const)(
  "binds Overture %s to one original fixed CLI/data command and rejects substitution",
  async (suffix) => {
    const operation = { kind: `data.overture${suffix}` as const, regionId: "europe/germany" };
    const f = await deadlineFixture(operation);
    try {
      expect(control.fixedCliArguments(operation)).toEqual([
        "data",
        `overture-${suffix.toLowerCase()}`,
        "europe/germany",
      ]);
      const original = await control.bindControlChildPhase(f.cliAuthority, f.slot);
      expect(original.execution.operationFingerprint).toBe(
        control.fixedDataBodyFingerprint(control.fixedDataCommandInput(operation)),
      );
      expect(() =>
        control.readFixedCliSpawnIntent(f.cli, f.cliExecution, [
          "data",
          "overture-sync",
          "europe/france",
        ]),
      ).toThrow();
      const issued = await control.issueControlChildPhase(f.cliAuthority, {
        ...f.slot,
      });
      await control.consumeControlChildDispatch(issued.dispatchTicket);
      await expect(control.consumeControlChildDispatch(issued.dispatchTicket)).rejects.toThrow();
      expect(
        (await control.lookupControlChildPhaseAttempt(f.cliAuthority, f.slot))?.execution,
      ).toEqual(original.execution);
    } finally {
      f.close();
    }
  },
  30000,
);
