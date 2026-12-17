import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { HOST_EXTENSION_REQUEST_BYTES } from "@openmapx/core/api-contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { runHostExtensionCommand } from "../extension-host-command";

const calls = vi.hoisted(() => ({
  db: vi.fn(),
  guard: vi.fn(),
  registry: vi.fn(),
  admit: vi.fn(),
  wait: vi.fn(),
}));
vi.mock("../../db", () => ({ sql: calls.db }));
vi.mock("@openmapx/core/jobs", () => ({ assertNoPendingRestoreReplay: calls.guard }));
vi.mock("../service-registry", () => ({ initServiceRegistry: calls.registry }));
vi.mock("../extension-host-reconcile", () => ({ waitForExtensionReload: calls.wait }));
vi.mock("../extension-host-admission", () => ({ admitHostExtension: calls.admit }));

const folder = join(import.meta.dirname, "../../db/migrations");
const journal = JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8"));
const latest = journal.entries.at(-1);
const hash = createHash("sha256")
  .update(readFileSync(join(folder, latest.tag + ".sql")))
  .digest("hex");
const request = {
  action: "preflight",
  target: { id: "example", operation: "disable" },
};
const accepted = { outcome: "admitted", claims: [] };
const invalid = { outcome: "refused", reason: "invalid" };
const unavailable = { outcome: "refused", reason: "unavailable" };
const input = JSON.stringify(request);
const send = (...chunks: (string | Buffer)[]) =>
  runHostExtensionCommand(Readable.from(chunks.map((x) => Buffer.from(x))), folder);
beforeEach(() => {
  vi.resetAllMocks();
  calls.db.mockResolvedValue([{ applied: String(latest.when), hash }]);
  calls.admit.mockResolvedValue(accepted);
});
it("checks pending restores and the installed schema, loads the registry and admits one command", async () => {
  expect(await send(input.slice(0, 5), input.slice(5))).toEqual(accepted);
  expect(calls.guard).toHaveBeenCalledWith(calls.db);
  expect(calls.db).toHaveBeenCalledOnce();
  expect(calls.registry).toHaveBeenCalledWith({ strict: true });
  expect(calls.admit).toHaveBeenCalledExactlyOnceWith(request);
  expect(calls.registry).toHaveBeenCalledBefore(calls.admit);
});
it.each([
  [],
  [" "],
  [input, input],
  ['{"action":"do-something"}'],
  [JSON.stringify({ ...request, actorId: "admin" })],
  [Buffer.from([0xff]), input],
  [input, Buffer.alloc(HOST_EXTENSION_REQUEST_BYTES, 32)],
])(
  "rejects malformed or oversized input without opening the installation ($#)",
  async (...chunks) => {
    expect(await send(...chunks)).toEqual(invalid);
    expect(calls.guard).not.toHaveBeenCalled();
    expect(calls.db).not.toHaveBeenCalled();
    expect(calls.registry).not.toHaveBeenCalled();
    expect(calls.admit).not.toHaveBeenCalled();
  },
);
it.each([
  [],
  [{ applied: String(latest.when - 1), hash }],
  [{ applied: String(latest.when + 1), hash }],
  [{ applied: String(latest.when), hash: "wrong" }],
])("refuses an older, newer, missing or different database ($#)", async (...rows) => {
  calls.db.mockResolvedValue(rows);
  expect(await send(input)).toEqual(unavailable);
  expect(calls.registry).not.toHaveBeenCalled();
  expect(calls.admit).not.toHaveBeenCalled();
});
it.each(["guard", "db", "registry"] as const)(
  "fails closed and returns no error text on %s failure",
  async (port) => {
    calls[port].mockRejectedValue(new Error(input));
    expect(await send(input)).toEqual(unavailable);
    expect(calls.admit).not.toHaveBeenCalled();
  },
);
it("does not claim a refusal when a result cannot be delivered after admission", async () => {
  calls.admit.mockResolvedValue({ ...accepted, message: input });
  await expect(send(input)).rejects.toThrow("unconfirmed");
});

it("confirms reconcile only after the live reload succeeds", async () => {
  const input = JSON.stringify({
    action: "reconcile",
    target: { id: "example", transactionId: `txn1_${"a".repeat(24)}`, deltas: [] },
  });
  const jobId = "58eb3800-957d-4cbb-8413-6c8c76379855";
  calls.admit.mockResolvedValue({ outcome: "queued", jobId });
  calls.wait.mockRejectedValueOnce(Error("unconfirmed"));
  await expect(send(input)).rejects.toThrow("unconfirmed");
  expect(calls.wait).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(await send(input)).toEqual({ outcome: "reconciled" });
});
