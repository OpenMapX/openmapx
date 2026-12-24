import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import { expect, it } from "vitest";
import { emailCodeOptions, verificationIdentifierStorage } from "./verification-secrets";

const EMAIL = "person@example.test";

function buildAuth(secret = "test-secret-value-for-verification-storage") {
  const store = {
    user: [],
    session: [],
    account: [],
    verification: [] as { identifier: string; value: string }[],
  };
  const sent: { code?: string; token?: string } = {};
  const auth = betterAuth({
    database: memoryAdapter(store),
    secret,
    baseURL: "http://localhost:3001",
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ token }) => {
        sent.token = token;
      },
    },
    verification: { storeIdentifier: verificationIdentifierStorage },
    plugins: [
      emailOTP({
        ...emailCodeOptions(secret),
        sendVerificationOTP: async ({ otp }) => {
          sent.code = otp;
        },
      }),
    ],
  });
  return { auth, store, sent };
}

async function withAccount() {
  const built = buildAuth();
  await built.auth.api.signUpEmail({
    body: { name: "Person", email: EMAIL, password: "original-password" },
  });
  const signIn = (password: string) =>
    built.auth.api.signInEmail({ body: { email: EMAIL, password } });
  return { ...built, signIn };
}

it("mails a twelve-digit code and stores only a keyed hash of it", async () => {
  const { auth, store, sent, signIn } = await withAccount();
  await auth.api.requestPasswordResetEmailOTP({ body: { email: EMAIL } });
  const { code } = sent;
  if (!code) throw new Error("No code was sent");
  expect(code).toMatch(/^\d{12}$/);

  const stored = store.verification[0];
  // Account erasure finds a person's codes by this plain identifier.
  expect(stored?.identifier).toBe(`forget-password-otp-${EMAIL}`);
  expect(stored?.value).not.toContain(code);
  const hash = await emailCodeOptions("another-secret").storeOTP.hash(code);
  expect(stored?.value).not.toContain(hash);

  const storedHash = stored?.value.slice(0, stored.value.lastIndexOf(":")) ?? "";
  await expect(
    auth.api.resetPasswordEmailOTP({
      body: { email: EMAIL, otp: storedHash, password: "changed-password" },
    }),
  ).rejects.toMatchObject({ body: { code: "INVALID_OTP" } });
  await auth.api.resetPasswordEmailOTP({
    body: { email: EMAIL, otp: code, password: "changed-password" },
  });
  await expect(signIn("changed-password")).resolves.toMatchObject({ user: { email: EMAIL } });
});

it("keeps a code usable after wrong entries by someone else", async () => {
  const { auth, sent, signIn } = await withAccount();
  await auth.api.requestPasswordResetEmailOTP({ body: { email: EMAIL } });
  const { code } = sent;
  if (!code) throw new Error("No code was sent");
  const reset = (otp: string) =>
    auth.api.resetPasswordEmailOTP({ body: { email: EMAIL, otp, password: "changed-password" } });
  const wrong = code === "000000000000" ? "1".repeat(12) : "0".repeat(12);
  for (let entry = 0; entry < 20; entry++)
    await expect(reset(wrong)).rejects.toMatchObject({ body: { code: "INVALID_OTP" } });
  await reset(code);
  await expect(signIn("changed-password")).resolves.toMatchObject({ user: { email: EMAIL } });
});

it("stores a password link so that the row cannot be used as a link", async () => {
  const { auth, store, sent, signIn } = await withAccount();
  await auth.api.requestPasswordReset({ body: { email: EMAIL } });
  const { token } = sent;
  if (!token) throw new Error("No link was sent");
  const { identifier } = store.verification[0] ?? { identifier: "" };
  expect(identifier).toMatch(/^password-link-sha256:/);
  expect(identifier).not.toContain(token);

  for (const replayed of [identifier, identifier.slice(identifier.indexOf(":") + 1)])
    await expect(
      auth.api.resetPassword({ body: { token: replayed, newPassword: "changed-password" } }),
    ).rejects.toMatchObject({ body: { code: "INVALID_TOKEN" } });
  await auth.api.resetPassword({ body: { token, newPassword: "changed-password" } });
  await expect(signIn("changed-password")).resolves.toMatchObject({ user: { email: EMAIL } });
});

it("still accepts a password link issued before links were hashed", async () => {
  const { auth, store, sent, signIn } = await withAccount();
  await auth.api.requestPasswordReset({ body: { email: EMAIL } });
  const row = store.verification[0];
  if (!row || !sent.token) throw new Error("No link was sent");
  row.identifier = `reset-password:${sent.token}`;
  await auth.api.resetPassword({ body: { token: sent.token, newPassword: "changed-password" } });
  await expect(signIn("changed-password")).resolves.toMatchObject({ user: { email: EMAIL } });
});
