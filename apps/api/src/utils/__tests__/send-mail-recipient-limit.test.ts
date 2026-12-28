import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAIL_RECIPIENT_HOURLY_LIMIT } from "../mail-recipient-limit";

const mocks = vi.hoisted(() => {
  const counts = new Map<string, number>();
  return {
    counts,
    secretRows: [] as { key: string; keyVersion: number }[],
    smtp: vi.fn(async () => ({})),
    disclosure: vi.fn(async () => undefined),
    store: {
      eval: vi.fn(async (_script: string, _keys: number, key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      }),
    },
  };
});
vi.mock("../../db", () => ({
  db: {
    transaction(run: (tx: unknown) => Promise<unknown>) {
      return run(this);
    },
    select: (fields?: unknown) => ({
      from: () => ({
        where: async () => (fields ? [] : mocks.secretRows),
        // biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable; the stub mirrors that.
        then: (resolve: (rows: unknown[]) => unknown) =>
          Promise.resolve(mocks.secretRows).then(resolve),
      }),
    }),
  },
}));

import { appLogger } from "../../services/app-logger.js";

vi.mock("../../redis-control", () => ({ controlRedis: mocks.store }));
vi.mock("../../privacy/disclosures.js", () => ({
  recordDataDisclosureBestEffort: mocks.disclosure,
}));
vi.mock("nodemailer", () => ({ createTransport: () => ({ sendMail: mocks.smtp }) }));

import { sendAuthMail, sendMail } from "../email";

beforeEach(() => {
  mocks.counts.clear();
  mocks.secretRows.length = 0;
  mocks.smtp.mockClear();
  mocks.disclosure.mockClear();
  mocks.store.eval.mockClear();
  vi.stubEnv("EMAILLABS_APP_KEY", "");
  vi.stubEnv("LETTERMINT_API_TOKEN", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const message = (to: string) => ({
  to,
  subject: "Synthetic",
  text: "synthetic mail",
  disclosure: { userId: "user-1", operationCode: "auth.reset-password.email" },
});

it("returns before anonymous mail delivery and records disclosure only after handoff", async () => {
  const delivery = Promise.withResolvers<Record<string, never>>();
  mocks.smtp.mockReturnValueOnce(delivery.promise);
  let returned = false;
  const queued = sendAuthMail(message("person@example.test")).then(() => {
    returned = true;
  });
  try {
    await vi.waitFor(() => expect(mocks.smtp).toHaveBeenCalledOnce());
    expect(returned).toBe(true);
    expect(mocks.disclosure).not.toHaveBeenCalled();
  } finally {
    delivery.resolve({});
    await queued;
    await vi.waitFor(() => expect(mocks.disclosure).toHaveBeenCalledOnce());
  }
});

it("stops request-driven auth mail to one mailbox at the hourly limit, silently", async () => {
  for (let index = 0; index < MAIL_RECIPIENT_HOURLY_LIMIT; index += 1)
    await expect(sendAuthMail(message("person@example.test"))).resolves.toBeUndefined();
  await expect(sendAuthMail(message("Person+again@example.test"))).resolves.toBeUndefined();
  await vi.waitFor(() => expect(mocks.smtp).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT), {
    timeout: 5000,
  });
  await vi.waitFor(
    () => expect(mocks.disclosure).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT),
    { timeout: 5000 },
  );
  await sendAuthMail(message("other@example.test"));
  await vi.waitFor(
    () => expect(mocks.smtp).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT + 1),
    { timeout: 5000 },
  );
});

it("neither counts nor limits privacy and administrator mail", async () => {
  for (let index = 0; index <= MAIL_RECIPIENT_HOURLY_LIMIT; index += 1)
    await sendAuthMail(message("person@example.test"));
  await vi.waitFor(() => expect(mocks.smtp).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT), {
    timeout: 5000,
  });
  const countedCalls = mocks.store.eval.mock.calls.length;

  await sendMail(message("person@example.test"));
  await vi.waitFor(
    () => expect(mocks.smtp).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT + 1),
    { timeout: 5000 },
  );
  expect(mocks.store.eval.mock.calls).toHaveLength(countedCalls);
});

it("delivers auth mail uncounted when the shared store cannot answer", async () => {
  mocks.store.eval.mockRejectedValueOnce(new Error("connection refused"));
  await sendAuthMail(message("person@example.test"));
  await vi.waitFor(() => expect(mocks.smtp).toHaveBeenCalledOnce(), { timeout: 5000 });
});

it("logs only diagnostic fields for rejected authentication mail", async () => {
  const log = vi.spyOn(appLogger, "add").mockImplementation(() => {});
  mocks.smtp.mockRejectedValueOnce(
    Object.assign(new Error("synthetic mail"), {
      command: "AUTH LOGIN",
      responseCode: 535,
      code: "EAUTH",
      response: "person@example.test",
    }),
  );
  await sendAuthMail(message("person@example.test"));
  await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
  expect(log.mock.calls[0]?.[0]).toEqual({
    level: "warn",
    source: "mail",
    time: expect.any(Number),
    message: "Authentication mail delivery failed",
    metadata: {
      provider: "smtp",
      errorClass: "MailDeliveryRefusedError",
      responseCode: 535,
      code: "EAUTH",
    },
  });
});

it("logs the selected provider without sensitive details when a stored credential cannot be decrypted", async () => {
  vi.stubEnv("SMTP_USER", "mailer");
  vi.stubEnv("SMTP_PASSWORD", "");
  mocks.secretRows.push({ key: "smtp.password", keyVersion: -1 });
  const log = vi.spyOn(appLogger, "add").mockImplementation(() => {});
  await sendAuthMail(message("person@example.test"));
  await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
  expect(log.mock.calls[0]?.[0]).toEqual({
    level: "warn",
    source: "mail",
    time: expect.any(Number),
    message: "Authentication mail delivery failed",
    metadata: { provider: "smtp", errorClass: "SecretSettingUnreadableError" },
  });
  expect(mocks.smtp).not.toHaveBeenCalled();
  expect(mocks.disclosure).not.toHaveBeenCalled();
});
