import type { ExecutionRef } from "@openmapx/core/ops";
import { canonicalJson } from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseClientExec } from "../src/lib/database-session";
import { cliProcessOptions } from "../src/lib/execution-deadline";

type Reply = string | Error | (() => Promise<string>);
const compose = vi.hoisted(() => ({
  calls: [] as { rootDir: string | undefined; args: string[]; timeout: number | undefined }[],
  replies: [] as Reply[],
}));

vi.mock("../src/lib/rollback", () => ({
  cliComposeRunner: (rootDir?: string) => async (args: readonly string[]) => {
    // The process bound the real compose wrapper would apply to this call.
    const { timeout } = cliProcessOptions() as { timeout?: number };
    compose.calls.push({ rootDir, args: [...args], timeout });
    const reply = compose.replies.shift();
    if (reply === undefined) throw Error("unexpected database call");
    if (reply instanceof Error) throw reply;
    return { stdout: typeof reply === "string" ? reply : await reply() };
  },
}));

const { hostReleaseFence } = await import("../src/lib/host-release-fence");

const updateId = "6f1c2a3b-0d4e-4f5a-8b6c-7d8e9f0a1b2c";
const otherUpdateId = "7a2d3b4c-1e5f-4a6b-9c7d-8e9f0a1b2c3d";
const digest = "c".repeat(64);
const manifestDigest = `sha256:${digest}`;
const fromRevisionId = `cfg1_${"x".repeat(43)}`;
let owner: ExecutionRef;
const rootDir = "/srv/openmapx";

function fenceInput(overrides: Record<string, unknown> = {}) {
  return {
    maintenanceId: updateId,
    candidateId: updateId,
    ownerPrepare: { ...owner, ...overrides },
    planDigest: digest,
    revisionId: fromRevisionId,
    hardlinkPlanDigest: null,
    serviceIds: ["data-manager"],
    coordinatorMode: "require-running",
  };
}
function row(overrides: Record<string, unknown> = {}) {
  return {
    maintenance_id: updateId,
    fence_id: owner.executionId,
    operation_key: owner.operationKey,
    candidate_id: updateId,
    plan_digest: digest,
    input: fenceInput(),
    status: "prepared",
    outcome: null,
    ...overrides,
  };
}
function verdict(value: Record<string, unknown> | null, flags: Record<string, boolean> = {}) {
  return `openmapx-host-release-fence ${JSON.stringify({
    row: value,
    otherPrepared: false,
    identityInUse: false,
    activeJob: false,
    preparingPackage: false,
    expired: false,
    ...flags,
  })}`;
}
function statements(call: { args: string[] }): string[] {
  return call.args.flatMap((arg, index) => (call.args[index - 1] === "-c" ? [arg] : []));
}
function decodedJson(statement: string): unknown {
  const encoded = /decode\('([A-Za-z0-9+/=]+)','base64'\)/.exec(statement)?.[1];
  if (!encoded) throw Error("statement carries no encoded JSON");
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
}
const prepare = (overrides: Record<string, unknown> = {}) =>
  hostReleaseFence.prepare({
    rootDir,
    updateId,
    owner,
    fromRevisionId,
    manifestDigest,
    ...overrides,
  } as Parameters<typeof hostReleaseFence.prepare>[0]);

beforeEach(() => {
  compose.calls.length = 0;
  compose.replies.length = 0;
  owner = {
    executor: "host-cli",
    principal: "host-cli",
    executionId: "0b9c8d7e-6f5a-4b3c-9d2e-1f0a9b8c7d6e",
    operationKey: `opk1_${"A".repeat(22)}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 3_600_000,
  };
});
afterEach(() => {
  vi.useRealTimers();
});

describe("hostReleaseFence.prepare", () => {
  it("runs fixed psql in the database container and inserts the update's fence after taking the admission lock alone", async () => {
    compose.replies.push(verdict(row()));
    await prepare();
    expect(compose.calls).toHaveLength(1);
    const [call] = compose.calls;
    if (!call) throw Error("no call");
    expect(call.rootDir).toBe(rootDir);
    expect(call.args.slice(0, databaseClientExec("postgis").length + 1)).toEqual([
      ...databaseClientExec("postgis"),
      "psql",
    ]);
    expect(call.args).toEqual(
      expect.arrayContaining(["-U", "postgres", "-d", "openmapx", "-v", "ON_ERROR_STOP=1"]),
    );
    const sql = statements(call);
    const begin = sql.indexOf("BEGIN ISOLATION LEVEL READ COMMITTED");
    const lock = sql.findIndex((statement) =>
      statement.includes("pg_advisory_xact_lock(5197144,2)"),
    );
    const insert = sql.findIndex((statement) =>
      statement.startsWith("INSERT INTO data_manager.configuration_fence"),
    );
    const commit = sql.indexOf("COMMIT");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(lock).toBe(begin + 1);
    // The lock is its own statement, so the checks read after it is held.
    expect(sql[lock]).not.toContain("INSERT");
    expect(sql[lock]).not.toContain("data_manager.");
    expect(insert).toBe(lock + 1);
    expect(commit).toBe(insert + 1);
    expect(sql.at(-1)).toContain("'openmapx-host-release-fence '");
    expect(sql.slice(0, begin).join(";")).toMatch(/lock_timeout/);
    expect(sql.slice(0, begin).join(";")).toMatch(/statement_timeout/);
    const statement = sql[insert] ?? "";
    for (const refusal of [
      "status='prepared'",
      "finished_at IS NULL",
      "execution_state->>'publication'='unknown'",
      "offline_package_job WHERE status='preparing'",
      "clock_timestamp()<",
    ])
      expect(statement).toContain(refusal);
    expect(statement).toContain(`'${updateId}'::uuid`);
    expect(statement).toContain(`'${owner.executionId}'::uuid`);
    expect(statement).toContain(`'${owner.operationKey}'`);
    expect(statement).toContain(`'${digest}'`);
    expect(decodedJson(statement)).toEqual(fenceInput());
    // The payload travels encoded; no JSON text reaches the SQL.
    expect(sql.join("\n")).not.toContain('"ownerPrepare"');
  });

  it("accepts the bare manifest digest as well", async () => {
    compose.replies.push(verdict(row()));
    await prepare({ manifestDigest: digest });
    expect(
      decodedJson(
        statements(compose.calls[0] ?? { args: [] }).find((s) => s.startsWith("INSERT")) ?? "",
      ),
    ).toMatchObject({ planDigest: digest });
  });

  it("refuses identities the fence cannot record before running anything", async () => {
    const cases: Record<string, unknown>[] = [
      { updateId: "not-a-uuid" },
      { updateId: updateId.toUpperCase() },
      { updateId: `${updateId}'; DROP TABLE data_manager.job; --` },
      { owner: { ...owner, executor: "ops-agent", executionId: `job1_${"a".repeat(20)}` } },
      { owner: { ...owner, principal: "api" } },
      { owner: { ...owner, executionId: owner.executionId.toUpperCase() } },
      { owner: { ...owner, extra: true } },
      { owner: { ...owner, deadlineAt: Date.now() - 1 } },
      { owner: { ...owner, operationKey: "opk1_'; SELECT 1; --aaaaaaaa" } },
      { manifestDigest: "sha256:abc" },
      { manifestDigest: `sha512:${digest}` },
      { fromRevisionId: "cfg1_short" },
      { fromRevisionId: `cfg1_${"x".repeat(42)}'` },
    ];
    for (const overrides of cases) await expect(prepare(overrides)).rejects.toThrow();
    expect(compose.calls).toHaveLength(0);
  });

  it("is idempotent only for the identical, unaltered owner and payload", async () => {
    compose.replies.push(verdict(row()), verdict(row()));
    await prepare();
    await prepare();
    compose.replies.push(verdict(row({ input: fenceInput({ deadlineAt: owner.deadlineAt + 1 }) })));
    await expect(prepare()).rejects.toThrow(/another/);
    compose.replies.push(
      verdict(row({ input: { ...fenceInput(), revisionId: `cfg1_${"y".repeat(43)}` } })),
    );
    await expect(prepare()).rejects.toThrow(/another/);
  });

  it("never fences an update whose fence was already settled", async () => {
    compose.replies.push(verdict(row({ status: "settled", outcome: "unused" })));
    await expect(prepare()).rejects.toThrow(/settled/);
  });

  it("fails closed on a corrupt or foreign row for the update", async () => {
    const foreign = [
      row({ input: { ...fenceInput(), serviceIds: ["api", "data-manager"] } }),
      row({ input: { ...fenceInput(), hardlinkPlanDigest: "d".repeat(64) } }),
      row({ input: { ...fenceInput(), coordinatorMode: "ensure-running" } }),
      row({ input: { ...fenceInput(), unexpected: 1 } }),
      row({ input: fenceInput({ executor: "ops-agent", executionId: `job1_${"a".repeat(20)}` }) }),
      row({ fence_id: otherUpdateId }),
      row({ operation_key: `opk1_${"B".repeat(22)}` }),
      row({ plan_digest: "d".repeat(64) }),
      row({ candidate_id: otherUpdateId }),
      row({ maintenance_id: otherUpdateId }),
      row({ status: "refused", outcome: null }),
      row({ status: "prepared", outcome: "applied" }),
      { ...row(), extra: true },
    ];
    for (const value of foreign) {
      compose.replies.push(verdict(value));
      await expect(prepare()).rejects.toThrow();
    }
  });

  it("reports a refusal as busy when the database shows nothing was prepared", async () => {
    for (const flag of ["otherPrepared", "activeJob", "preparingPackage"]) {
      compose.replies.push(verdict(null, { [flag]: true }));
      await expect(prepare()).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/^configuration_maintenance_busy/),
      });
    }
    compose.replies.push(verdict(null));
    await expect(prepare()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("refuses a prepare that reached the database after its window or with an owner in use", async () => {
    compose.replies.push(verdict(null, { expired: true }));
    const expired = await prepare().catch((error: unknown) => error);
    expect(expired).toBeInstanceOf(Error);
    expect((expired as { statusCode?: number }).statusCode).toBeUndefined();
    compose.replies.push(verdict(null, { identityInUse: true }));
    const inUse = await prepare().catch((error: unknown) => error);
    expect((inUse as Error).message).toMatch(/owner/);
    expect((inUse as { statusCode?: number }).statusCode).toBeUndefined();
  });

  it("bounds the window it may commit in by its own process bound and the owner's deadline", async () => {
    compose.replies.push(verdict(row()));
    const before = Date.now();
    await prepare();
    const insert = statements(compose.calls[0] ?? { args: [] }).find((s) => s.startsWith("INSERT"));
    const notAfter = Number(
      /clock_timestamp\(\)<to_timestamp\((\d+)\/1000\.0\)/.exec(insert ?? "")?.[1],
    );
    expect(notAfter).toBeGreaterThan(before);
    expect(notAfter).toBeLessThanOrEqual(Date.now() + 30_000);
    owner = { ...owner, deadlineAt: Date.now() + 5_000 };
    compose.replies.push(verdict(row()));
    await prepare();
    const second = statements(compose.calls[1] ?? { args: [] }).find((s) => s.startsWith("INSERT"));
    expect(second).toContain(`to_timestamp(${owner.deadlineAt}/1000.0)`);
  });

  it("requires the database's explicit confirmation", async () => {
    for (const stdout of [
      "",
      "COMMIT",
      verdict(row()).replace("openmapx-host-release-fence ", ""),
      `${verdict(row())}\n${verdict(row())}`,
      `notice\n${verdict(row())}`,
      `${verdict(row()).slice(0, -1)}`,
      verdict(row()).replace('"expired":false', '"expired":"no"'),
      verdict(row()).replace(',"expired":false', ""),
      verdict(row()).replace('"expired":false', '"expired":false,"extra":true'),
    ]) {
      compose.replies.push(stdout);
      await expect(prepare()).rejects.toThrow();
    }
    compose.replies.push(Error("exit 2: could not connect to server"));
    const failed = await prepare().catch((error: unknown) => error);
    expect((failed as Error).message).toMatch(/not confirmed/);
    expect((failed as { statusCode?: number }).statusCode).toBeUndefined();
  });

  it("does not mistake the SQL text in a failed command for a lock refusal", async () => {
    compose.replies.push(
      Error(
        "psql -c DO $$BEGIN RAISE EXCEPTION 'openmapx_host_fence_busy'; END$$ failed: connection lost",
      ),
    );
    await expect(prepare()).rejects.toThrow("not confirmed");
  });

  it("answers busy when the admission lock stays held", async () => {
    compose.replies.push(Error("exit 1: ERROR:  openmapx_host_fence_busy"));
    await expect(prepare()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("bounds the database process and stops waiting for an answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    owner = { ...owner, deadlineAt: Date.now() + 3_600_000 };
    compose.replies.push(() => new Promise<string>(() => {}));
    const pending = prepare().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await pending).toBeInstanceOf(Error);
    expect(compose.calls[0]?.timeout).toBeLessThanOrEqual(30_000);
    expect(compose.calls[0]?.timeout).toBeGreaterThan(0);
  });
});

describe("hostReleaseFence.verify", () => {
  const verify = (overrides: Record<string, unknown> = {}) =>
    hostReleaseFence.verify({ rootDir, updateId, manifestDigest, ...overrides } as Parameters<
      typeof hostReleaseFence.verify
    >[0]);

  it("confirms the update's prepared fence with a read-only query", async () => {
    compose.replies.push(verdict(row()));
    await verify();
    const sql = statements(compose.calls[0] ?? { args: [] });
    expect(sql.join("\n")).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    expect(sql).toContain("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    compose.replies.push(verdict(row()));
    await verify({ manifestDigest: digest });
  });

  it("refuses when the fence is absent, settled, foreign or for another release", async () => {
    for (const reply of [
      verdict(null),
      verdict(row({ status: "settled", outcome: "applied" })),
      verdict(row({ input: fenceInput({ principal: "api" }) })),
      verdict(row({ status: "refused" })),
    ]) {
      compose.replies.push(reply);
      await expect(verify()).rejects.toThrow();
    }
    compose.replies.push(verdict(row()));
    await expect(verify({ manifestDigest: `sha256:${"d".repeat(64)}` })).rejects.toThrow(
      /another release/,
    );
    await expect(verify({ updateId: "x" })).rejects.toThrow();
    await expect(verify({ manifestDigest: "nope" })).rejects.toThrow();
    expect(compose.calls).toHaveLength(5);
  });
});

describe("hostReleaseFence.settle", () => {
  const settle = (value: Record<string, unknown>) =>
    hostReleaseFence.settle({ rootDir, updateId, ...value } as Parameters<
      typeof hostReleaseFence.settle
    >[0]);

  it("settles only the update's own prepared row, compared field by field, while no data job is active", async () => {
    compose.replies.push(verdict(row()), verdict(row({ status: "settled", outcome: "applied" })));
    await settle({ outcome: "applied" });
    expect(compose.calls).toHaveLength(2);
    const read = statements(compose.calls[0] ?? { args: [] });
    expect(read.join("\n")).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    const write = statements(compose.calls[1] ?? { args: [] });
    const lock = write.findIndex((s) => s.includes("pg_advisory_xact_lock(5197144,2)"));
    const update = write.findIndex((s) => s.startsWith("UPDATE data_manager.configuration_fence"));
    expect(lock).toBeGreaterThan(write.indexOf("BEGIN ISOLATION LEVEL READ COMMITTED"));
    expect(update).toBe(lock + 1);
    const statement = write[update] ?? "";
    for (const guard of [
      `maintenance_id='${updateId}'::uuid`,
      `candidate_id='${updateId}'::uuid`,
      `fence_id='${owner.executionId}'::uuid`,
      `operation_key='${owner.operationKey}'`,
      `plan_digest='${digest}'`,
      "status='prepared'",
      "finished_at IS NULL",
      "execution_state->>'publication'='unknown'",
      "outcome='applied'",
    ])
      expect(statement).toContain(guard);
    expect(decodedJson(statement)).toEqual(fenceInput());
    expect(write.join("\n")).not.toContain("INSERT");
  });

  it("is idempotent on the same outcome and refuses another", async () => {
    compose.replies.push(verdict(row({ status: "settled", outcome: "contained" })));
    await settle({ outcome: "contained" });
    expect(compose.calls).toHaveLength(1);
    compose.replies.push(verdict(row({ status: "settled", outcome: "contained" })));
    await expect(settle({ outcome: "applied" })).rejects.toThrow(/contained/);
    expect(compose.calls).toHaveLength(2);
  });

  it("refuses to settle an update that never prepared a fence, except as unused", async () => {
    compose.replies.push(verdict(null));
    await expect(settle({ outcome: "applied" })).rejects.toThrow(/never prepared/);
    expect(compose.calls).toHaveLength(1);
  });

  it("leaves foreign, corrupt and refused rows untouched", async () => {
    for (const value of [
      row({ input: fenceInput({ executor: "ops-agent", executionId: `job1_${"a".repeat(20)}` }) }),
      row({ status: "refused" }),
      row({ plan_digest: "d".repeat(64) }),
      row({ input: { ...fenceInput(), maintenanceId: otherUpdateId } }),
    ]) {
      compose.replies.push(verdict(value));
      await expect(settle({ outcome: "contained" })).rejects.toThrow();
    }
    expect(compose.calls).toHaveLength(4);
  });

  it("keeps the fence prepared and answers busy while a data job is active", async () => {
    compose.replies.push(verdict(row()), verdict(row(), { activeJob: true }));
    await expect(settle({ outcome: "applied" })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("fails closed when the row changed before the settlement", async () => {
    compose.replies.push(
      verdict(row()),
      verdict(row({ input: fenceInput({ deadlineAt: owner.deadlineAt + 1 }) })),
    );
    await expect(settle({ outcome: "applied" })).rejects.toThrow();
    compose.replies.push(verdict(row()), verdict(row({ status: "settled", outcome: "unused" })));
    await expect(settle({ outcome: "applied" })).rejects.toThrow(/unused/);
  });

  it("requires the update's full identity to settle as unused", async () => {
    await expect(settle({ outcome: "unused" })).rejects.toThrow();
    await expect(settle({ outcome: "unused", owner })).rejects.toThrow();
    await expect(settle({ outcome: "discarded" })).rejects.toThrow();
    expect(compose.calls).toHaveLength(0);
  });

  it("settles a prepared fence as unused or leaves a settled record when none was prepared", async () => {
    compose.replies.push(verdict(row({ status: "settled", outcome: "unused" })));
    await settle({ outcome: "unused", owner, fromRevisionId, manifestDigest });
    expect(compose.calls).toHaveLength(1);
    const write = statements(compose.calls[0] ?? { args: [] });
    const update = write.find((s) => s.startsWith("UPDATE data_manager.configuration_fence")) ?? "";
    const insert =
      write.find((s) => s.startsWith("INSERT INTO data_manager.configuration_fence")) ?? "";
    expect(write.indexOf(update)).toBeLessThan(write.indexOf(insert));
    expect(write.indexOf(insert)).toBeLessThan(write.indexOf("COMMIT"));
    expect(decodedJson(update)).toEqual(fenceInput());
    expect(decodedJson(insert)).toEqual(fenceInput());
    expect(insert).toContain("'settled','unused'");
    expect(insert).toContain(`maintenance_id='${updateId}'::uuid`);
    expect(insert).toContain(`fence_id='${owner.executionId}'::uuid`);
    expect(insert).toContain(`operation_key='${owner.operationKey}'`);
  });

  it("refuses unused for an update fenced under another identity", async () => {
    compose.replies.push(verdict(row({ input: fenceInput({ deadlineAt: owner.deadlineAt + 1 }) })));
    await expect(
      settle({ outcome: "unused", owner, fromRevisionId, manifestDigest }),
    ).rejects.toThrow(/another/);
    compose.replies.push(verdict(null, { identityInUse: true }));
    await expect(
      settle({ outcome: "unused", owner, fromRevisionId, manifestDigest }),
    ).rejects.toThrow(/owner/);
  });

  it("checks the settled record matches what it wrote", async () => {
    compose.replies.push(verdict(null));
    await expect(
      settle({ outcome: "unused", owner, fromRevisionId, manifestDigest }),
    ).rejects.toThrow();
    compose.replies.push(verdict(row({ status: "settled", outcome: "applied" })));
    await expect(
      settle({ outcome: "unused", owner, fromRevisionId, manifestDigest }),
    ).rejects.toThrow(/applied/);
  });

  it("does not touch another update's row", async () => {
    compose.replies.push(verdict(row()), verdict(row({ status: "settled", outcome: "applied" })));
    await settle({ outcome: "applied" });
    const write = statements(compose.calls[1] ?? { args: [] }).join("\n");
    expect(write).not.toContain(otherUpdateId);
    expect(write.match(/UPDATE data_manager\.configuration_fence/g)).toHaveLength(1);
    expect(canonicalJson(decodedJson(write))).toBe(canonicalJson(fenceInput()));
  });
});
