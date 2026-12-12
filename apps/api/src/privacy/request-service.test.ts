import { afterEach, expect, it, vi } from "vitest";
import { dataSubjectRequestEvent } from "../db/schema.js";
import { encrypt, secretAad } from "../services/secrets.js";
import { createDbMock } from "../test/db.js";
import { idempotencyFingerprint, PrivacyIdempotencyError } from "./idempotency.js";
import { PrivacyRequestService } from "./request-service.js";

afterEach(() => vi.unstubAllEnvs());

it("authenticates the original assisted locator before replaying a creation key", async () => {
  vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 7).toString("base64url"));
  const id = "previous";
  const locator = "one@example.test";
  const sealed = encrypt(
    JSON.stringify({ value: locator }),
    secretAad.dataSubjectRequestLocator(id),
  );
  const request = {
    id,
    locatorCiphertext: sealed.ciphertext,
    locatorIv: sealed.iv,
    locatorTag: sealed.tag,
    locatorKeyVersion: sealed.keyVersion,
  };
  const subject = { locatorType: "email", accountState: "unknown" } as const;
  const input = {
    kind: "access",
    channel: "post",
    userId: null,
    subject,
    receivedAt: null,
    locale: "en",
    timeZone: "UTC",
  } as const;
  const event = {
    requestId: id,
    payload: { operationDigest: idempotencyFingerprint({ action: "create", ...input }) },
  };
  const database = {
    transaction: async (callback: (tx: unknown) => Promise<void>) => callback(database),
    execute: async () => {},
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: async () => [table === dataSubjectRequestEvent ? event : request] }),
      }),
    }),
  };
  const service = new PrivacyRequestService({ database: database as never, catalogue: [] });
  const replay = (value: string) =>
    service.create({
      ...input,
      receivedAt: undefined,
      subject: { ...subject, locator: value },
      idempotencyKey: "same-creation-key",
    });
  await expect(replay(locator)).resolves.toEqual(request);
  await expect(replay("two@example.test")).rejects.toBeInstanceOf(PrivacyIdempotencyError);
  request.locatorTag = "broken";
  await expect(replay(locator)).rejects.toMatchObject({ code: "SUBJECT_LOCATOR_UNREADABLE" });
});

it("blocks a conflicting assisted locator without blocking matching or email links", () => {
  vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 7).toString("base64url"));
  const id = "linked";
  const sealed = encrypt(JSON.stringify({ value: "B" }), secretAad.dataSubjectRequestLocator(id));
  const row = {
    id,
    userId: "A",
    locatorType: "user_id",
    locatorCiphertext: sealed.ciphertext,
    locatorIv: sealed.iv,
    locatorTag: sealed.tag,
    locatorKeyVersion: sealed.keyVersion,
    legacyLinkDigest: null,
  };
  const service = new PrivacyRequestService();
  const conflict = expect.objectContaining({ code: "SUBJECT_LOCATOR_CONFLICT", statusCode: 409 });
  expect(() => service.subjectUserId(row)).toThrow(conflict);
  expect(service.subjectUserId({ ...row, userId: "B" })).toBe("B");
  expect(service.subjectUserId({ ...row, locatorType: "email" })).toBe("A");
  expect(service.subjectUserId({ ...row, userId: null })).toBe("B");
  // SHA-256 of "linked:B", as recorded before the link was cleared.
  const legacyLinkDigest = "90a7bb7f20ba92a2c36d12e46ae599fc48c4d4896ed777d5f9d51781aab13c3a";
  expect(service.subjectUserId({ ...row, userId: null, legacyLinkDigest })).toBe("B");
  expect(() =>
    service.subjectUserId({ ...row, userId: null, legacyLinkDigest: "mismatch" }),
  ).toThrow(conflict);
});

it("keeps the case active when a task appears before the completion lock", async () => {
  const outside = createDbMock();
  const locked = createDbMock();
  const request = { id: "case", status: "in_progress", version: 1 };
  outside.queueSelect([request]);
  outside.db.transaction.mockImplementation(locked.db.transaction);
  locked.queueSelect([{ ...request, version: 2 }]);
  locked.queueSelect([{ id: "late-task" }]);
  locked.queueUpdate([{ ...request, status: "completed" }]);
  const service = new PrivacyRequestService({ database: outside.db as never });
  await expect(service.finishExport(request.id, { kind: "subject" })).resolves.toMatchObject({
    status: "in_progress",
    version: 2,
  });
});

it("blocks refused deliveries while allowing completed cases with a complete archive", async () => {
  const locked = createDbMock();
  const service = new PrivacyRequestService();
  locked.queueSelect([{ status: "refused" }]);
  locked.queueSelect([{ status: "completed" }]);
  await expect(service.assertExportDelivery(locked.db as never, "case")).rejects.toMatchObject({
    code: "REQUEST_NOT_ACTIVE",
  });
  await expect(service.assertExportDelivery(locked.db as never, "case")).resolves.toBeUndefined();
});

it("refuses a self-service export when the resolved account differs from the session", async () => {
  const database = createDbMock();
  database.queueSelect([
    { id: "case", userId: "other", locatorType: "email", status: "in_progress" },
  ]);
  const service = new PrivacyRequestService({ database: database.db as never });
  await expect(
    service.beginSelfServiceExport({
      userId: "subject",
      sessionId: "session",
      kind: "access",
      locale: "en",
      timeZone: "UTC",
    }),
  ).rejects.toMatchObject({ code: "SUBJECT_LOCATOR_CONFLICT", statusCode: 409 });
});
