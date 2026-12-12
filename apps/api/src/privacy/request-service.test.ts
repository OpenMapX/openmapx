import { afterEach, expect, it, vi } from "vitest";
import { dataSubjectRequestEvent } from "../db/schema.js";
import { encrypt, secretAad } from "../services/secrets.js";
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
