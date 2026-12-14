import { request as httpRequest } from "node:http";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  BACKUP_RECIPIENT,
  encryptedBytes,
  installBackupAgent,
} from "../../__tests__/support/fake-backup-agent";
import { ApiOpsError } from "../../services/ops-client";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers";

const auth = installAdminRouteMocks();
const audit = vi.hoisted(() => ({
  values: vi.fn(),
  commit: vi.fn(),
}));
const auditTransaction = vi.hoisted(() => ({ insert: () => ({ values: audit.values }) }));
vi.mock("../../account/auth-database", () => ({
  currentAuthDatabase: () => ({
    transaction: async (write: (tx: typeof auditTransaction) => Promise<void>) => {
      await write(auditTransaction);
      await audit.commit();
    },
  }),
}));
const mocks = vi.hoisted(() => ({
  fresh: vi.fn(async (_session: unknown): Promise<boolean> => true),
  open: vi.fn(),
  inventory: vi.fn(
    async (): Promise<{ backups: unknown[]; recipients?: string[] }> => ({
      backups: [],
      recipients: [BACKUP_RECIPIENT],
    }),
  ),
}));
vi.mock("../../privacy/session-assurance", () => ({ hasFreshAssurance: mocks.fresh }));
installBackupAgent(mocks.open);
vi.mock("../../services/backup-status", () => ({ readBackupInventory: mocks.inventory }));

const BYTES = new Uint8Array(encryptedBytes);
const manifest = {
  name: "b1",
  createdAt: "2026-11-25T10:00:00.000Z",
  expiresAt: "2126-11-25T10:00:00.000Z",
  scope: "instance",
  labels: {},
  release: null,
};

/** Records each read: the signal it was given and whether its body was cancelled. */
interface ReadRecord {
  signal: AbortSignal;
  cancelled: boolean;
}

function opened(options: { body?: () => ReadableStream<Uint8Array>; reads?: ReadRecord[] }) {
  const body =
    options.body ??
    (() =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(BYTES.slice(0, 1000));
          controller.enqueue(BYTES.slice(1000));
          controller.close();
        },
      }));
  return {
    contentLength: BYTES.length,
    encrypted: true,
    recipients: [BACKUP_RECIPIENT],
    manifestSha256: "a".repeat(64),
    manifest,
    async read<T>(use: (stream: ReadableStream<Uint8Array>) => Promise<T>, signal: AbortSignal) {
      // As the real reader: an aborted signal never reaches the agent.
      signal.throwIfAborted();
      const record: ReadRecord = { signal, cancelled: false };
      options.reads?.push(record);
      const source = body();
      const watched = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const reader = source.getReader();
          try {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          } finally {
            reader.releaseLock();
          }
        },
        cancel(reason) {
          record.cancelled = true;
          return source.cancel(reason);
        },
      });
      return use(watched);
    },
  };
}

function freshAssurance(value: boolean) {
  mocks.fresh.mockResolvedValue(value);
}
function auditActions(): string[] {
  return auth.writeAuditLog.mock.calls.map(
    (call: unknown[]) => (call[0] as { action: string }).action,
  );
}
function agentCalls(): unknown[] {
  return mocks.open.mock.calls;
}

const url = "/api/admin/services/backups/b1/download";
let app: FastifyInstance;
beforeAll(async () => {
  const { adminBackupTransferRoute } = await import("../admin-backup-transfer");
  app = await createAdminTestApp(adminBackupTransferRoute, { prefix: "/api" });
});
afterAll(() => app?.close());
beforeEach(() => {
  freshAssurance(true);
  mocks.open.mockResolvedValue(opened({}));
});
afterEach(() => {
  vi.clearAllMocks();
  auth.getAdminSession.mockReturnValue(auth.session);
});

it("streams the portable file to a freshly authenticated admin", async () => {
  freshAssurance(true);
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toBe("application/octet-stream");
  expect(response.headers["content-disposition"]).toBe('attachment; filename="b1.omxbackup.age"');
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
  expect(Number(response.headers["content-length"])).toBe(response.rawPayload.length);
  expect(new Uint8Array(response.rawPayload)).toEqual(BYTES);
  expect(auditActions()).toContain("backup.download");
  expect(auth.writeAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "backup.download",
      actorId: auth.session.user.id,
      targetId: "b1",
      details: { name: "b1", encrypted: true },
    }),
    auditTransaction,
  );
  expect(mocks.open).toHaveBeenCalledWith("b1", expect.any(AbortSignal));
  expect(mocks.fresh).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: auth.session.session.id,
      userId: auth.session.user.id,
      mfaConfigured: false,
    }),
  );
});

it("sends a stale session through the fresh sign-in page", async () => {
  freshAssurance(false);
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(303);
  expect(response.headers.location).toBe("/auth/confirm?return=%2Fadmin%2Fsystem%2Fbackups");
  expect(response.rawPayload.length).toBe(0);
  expect(agentCalls()).toEqual([]);
  expect(auditActions()).toEqual([]);
});

it("refuses an impersonated session", async () => {
  auth.getAdminSession.mockReturnValue({
    ...auth.session,
    session: { ...auth.session.session, impersonatedBy: "other-admin" },
  });
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "A real full administrator session is required" });
  expect(mocks.fresh).not.toHaveBeenCalled();
  expect(agentCalls()).toEqual([]);
});

it.each([
  { encrypted: false, recipients: [BACKUP_RECIPIENT] },
  { encrypted: true, recipients: [] },
  { encrypted: true, recipients: ["unsupported"] },
])(
  "rejects an unsafe agent descriptor before audit or download ($encrypted, case %#)",
  async (descriptor) => {
    asAnotherAdmin();
    const reads: ReadRecord[] = [];
    mocks.open.mockResolvedValue({ ...opened({ reads }), ...descriptor });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(503);
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect(response.body).not.toContain(BACKUP_RECIPIENT);
    expect(auditActions()).toEqual([]);
    expect(reads).toEqual([]);
  },
);

/** Requests from another admin, so they do not use up the main admin's rate limit. */
function asAnotherAdmin() {
  auth.getAdminSession.mockReturnValue({
    ...auth.session,
    user: { ...auth.session.user, id: "recipients-admin" },
  });
}

it("refuses with 409, naming the cause and no key, when the recipients cannot be encrypted to", async () => {
  asAnotherAdmin();
  const TAG = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
  const X25519 = BACKUP_RECIPIENT;
  const HYBRID = `age1pq1${"q".repeat(1952)}`;
  for (const [recipients, cause] of [
    [[X25519, TAG], "include a key of a kind this release cannot encrypt to"],
    [[X25519, HYBRID], "and age encrypts to one kind at a time"],
  ] as const) {
    mocks.inventory.mockResolvedValueOnce({ backups: [], recipients: [...recipients] });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(409);
    const { error } = response.json() as { error: string };
    expect(error).toContain(cause);
    expect(error).toContain("nothing was downloaded");
    for (const key of recipients) expect(error).not.toContain(key);
  }
  expect(agentCalls()).toEqual([]);
  expect(auditActions()).toEqual([]);
});

it.each([{ recipients: [] }, { recipients: undefined }])(
  "requires known host keys before opening a download (case %#)",
  async ({ recipients }) => {
    asAnotherAdmin();
    mocks.inventory.mockResolvedValueOnce({ backups: [], recipients });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/BACKUP_RECIPIENTS/);
    expect(agentCalls()).toEqual([]);
    expect(auditActions()).toEqual([]);
  },
);

it("blocks downloads when the inventory cannot be read", async () => {
  asAnotherAdmin();
  mocks.inventory.mockRejectedValueOnce(new Error("The operations agent did not answer"));
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(503);
  expect(agentCalls()).toEqual([]);
  expect(auditActions()).toEqual([]);
});

it("refuses a malformed name before any agent call", async () => {
  const response = await app.inject({
    method: "GET",
    url: "/api/admin/services/backups/..%2Fetc/download",
  });
  expect(response.statusCode).toBe(400);
  expect(agentCalls()).toEqual([]);
});

it.each([
  { errorClass: "authorization" as const, status: 404 },
  { errorClass: "busy" as const, status: 409 },
  { errorClass: "runtime" as const, status: 503 },
])("answers $status when the agent refuses with $errorClass", async ({ errorClass, status }) => {
  mocks.open.mockRejectedValue(new ApiOpsError(errorClass));
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(status);
  expect(response.json()).toEqual({ error: expect.any(String) });
  expect(auditActions()).toEqual([]);
});

it.each(["insert", "commit"] as const)(
  "discards the stream when the audit %s fails",
  async (failure) => {
    const { writeAuditLog } =
      await vi.importActual<typeof import("../../utils/audit-log")>("../../utils/audit-log");
    auth.writeAuditLog.mockImplementationOnce(writeAuditLog);
    audit.values.mockReset();
    audit.commit.mockReset();
    (failure === "insert" ? audit.values : audit.commit).mockRejectedValueOnce(
      new Error("database down"),
    );
    const reads: ReadRecord[] = [];
    mocks.open.mockResolvedValue(opened({ reads }));
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(500);
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect(audit.values).toHaveBeenCalledWith(
      expect.objectContaining({ action: "backup.download" }),
    );
    expect(audit.commit).toHaveBeenCalledTimes(failure === "insert" ? 0 : 1);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.cancelled).toBe(true);
  },
);

it("answers 503 when the agent stream cannot be read", async () => {
  mocks.open.mockResolvedValue({
    ...opened({}),
    read: async () => {
      throw new Error("The backup stream could not be read (status 410)");
    },
  });
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ error: expect.any(String) });
});

/** A body that sends one chunk and then never ends, with the read it belongs to. */
function agentStreamThatNeverEnds(): ReadRecord[] {
  const reads: ReadRecord[] = [];
  mocks.open.mockResolvedValue(
    opened({
      reads,
      body: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(BYTES.slice(0, 100));
          },
        }),
    }),
  );
  return reads;
}

let listening: Promise<string> | undefined;
async function serverPort(): Promise<string> {
  listening ??= app.listen({ port: 0, host: "127.0.0.1" });
  return new URL(await listening).port;
}

async function disconnectAfterHeaders(path: string): Promise<void> {
  const port = await serverPort();
  await new Promise<void>((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (response) => {
      response.once("data", () => {
        request.destroy();
        resolve();
      });
    });
    request.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
    });
    request.end();
  });
}

it("aborts the agent request when the browser disconnects", async () => {
  freshAssurance(true);
  const reads = agentStreamThatNeverEnds();
  await disconnectAfterHeaders(url);
  await vi.waitFor(() => expect(reads[0]?.signal.aborted).toBe(true));
  expect(mocks.open.mock.calls[0]?.[1]).toBe(reads[0]?.signal);
});

it("closes an opened stream when the browser leaves before the read", async () => {
  const reads: ReadRecord[] = [];
  mocks.open.mockResolvedValue(opened({ reads }));
  let entered = () => {};
  const auditing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finishAudit = () => {};
  auth.writeAuditLog.mockImplementationOnce(async () => {
    entered();
    await new Promise<void>((resolve) => {
      finishAudit = resolve;
    });
  });
  const port = await serverPort();
  const request = httpRequest({ host: "127.0.0.1", port, path: url, method: "GET" });
  request.on("error", () => {});
  request.end();
  await auditing;
  request.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  finishAudit();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  expect(reads[0]?.cancelled).toBe(true);
});
