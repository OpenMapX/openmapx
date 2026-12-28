import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeErasureJournal,
  isErasedSubject,
  readErasureJournal,
} from "@openmapx/core/erasure-journal";
import { en } from "@openmapx/i18n";
import { symmetricDecrypt } from "better-auth/crypto";
import { asc, eq, inArray, sql } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import {
  account,
  adminAuditLog,
  jwks,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  session,
  sessionAuthAssurance,
  twoFactor,
  user,
} from "./db/schema";
import { authRoute } from "./routes/auth";
import { createMigratedPostgresFixture } from "./test/postgres-fixture";

const describeDatabase = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
const BASE_URL = "http://localhost:3001";
const REDIRECT_URI = "https://timeline.example.test/users/auth/openmapx/callback";
const PASSWORD = "fixture-password-1234";
const SECRET = randomBytes(48).toString("base64url");

describeDatabase("production authentication on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
  let auth: typeof import("./auth")["auth"];
  let server: FastifyInstance;
  const mail: { to: string; text: string }[] = [];
  let journalDirectory = "";
  let journal = "";
  const journalKey = randomBytes(32);

  beforeAll(async () => {
    fixture = await createMigratedPostgresFixture();
    // Account deletion writes a pseudonymous erasure receipt.
    journalDirectory = mkdtempSync(join(tmpdir(), "openmapx-auth-postgres-"));
    journal = join(journalDirectory, "erasure.jsonl");
    const keyFile = join(journalDirectory, "journal.key");
    writeFileSync(keyFile, journalKey.toString("base64url"), { mode: 0o444 });
    initializeErasureJournal(journal, journalKey);
    vi.stubEnv("ERASURE_JOURNAL_KEY_FILE", keyFile);
    vi.stubEnv("ERASURE_JOURNAL_KEY_UID", String(process.getuid?.() ?? 0));
    vi.stubEnv("ERASURE_JOURNAL_PATH", journal);
    vi.stubEnv("BETTER_AUTH_URL", BASE_URL);
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    vi.stubEnv("CORS_ORIGIN", "http://localhost:3000");
    vi.stubEnv("OSM_CLIENT_ID", "fixture-osm-client");
    vi.stubEnv("OSM_CLIENT_SECRET", "fixture-osm-secret");
    vi.stubEnv("OSM_API_URL", "https://osm-fixture.example.test");
    vi.stubEnv("OSM_WEB_URL", "https://osm-fixture.example.test");
    vi.stubEnv(
      "OSM_DISCOVERY_URL",
      "https://osm-fixture.example.test/.well-known/openid-configuration",
    );
    vi.doMock("./db", () => ({ db: fixture.db, sql: fixture.sql }));
    vi.doMock("./utils/email", () => {
      const capture = async (message: { to: string; text: string }) => {
        mail.push(message);
      };
      return { sendMail: capture, sendAuthMail: capture };
    });
    // No public provider or mail request is needed for these local protocols.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === "https://osm-fixture.example.test/.well-known/openid-configuration") {
          return Response.json({
            issuer: "https://osm-fixture.example.test",
            authorization_endpoint: "https://osm-fixture.example.test/oauth2/authorize",
            token_endpoint: "https://osm-fixture.example.test/oauth2/token",
          });
        }
        if (url === "https://osm-fixture.example.test/oauth2/token") {
          return Response.json({
            access_token: "fixture-osm-access-token",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (url === "https://osm-fixture.example.test/api/0.6/user/details.json") {
          return Response.json({ user: { id: 4242, display_name: "Fixture Mapper" } });
        }
        throw new Error("External network forbidden in auth fixture");
      }),
    );
    ({ auth } = await import("./auth"));
    server = Fastify();
    await server.register(authRoute, {
      authHandler: auth.handler,
      authUiOrigin: "http://localhost:3000",
    });
    const { accountSessionsRoute } = await import("./routes/account-sessions");
    await server.register(accountSessionsRoute, { prefix: "/api" });
    await server.ready();
  }, 90_000);

  afterAll(async () => {
    try {
      await server?.close();
    } finally {
      try {
        await fixture?.stop();
      } finally {
        vi.doUnmock("./db");
        vi.doUnmock("./utils/email");
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        if (journalDirectory) rmSync(journalDirectory, { recursive: true, force: true });
      }
    }
  });

  async function request(path: string, body?: Record<string, unknown>, cookie = "") {
    return server.inject({
      method: body ? "POST" : "GET",
      url: path,
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:3000",
        cookie,
        "user-agent": "auth-postgres-fixture",
      },
      ...(body ? { payload: body } : {}),
    });
  }

  function cookies(response: Awaited<ReturnType<typeof request>>) {
    return response.cookies
      .filter((cookie) => cookie.value)
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  async function sessions(userId: string) {
    return fixture.db.select().from(session).where(eq(session.userId, userId));
  }
  async function assurances(userId: string) {
    return fixture.db
      .select()
      .from(sessionAuthAssurance)
      .where(eq(sessionAuthAssurance.userId, userId));
  }

  async function verifiedUser(email: string) {
    const signup = await request("/api/auth/sign-up/email", {
      email,
      name: "Fixture User",
      password: PASSWORD,
    });
    expect(signup.statusCode, signup.body).toBe(200);
    const userId = signup.json().user.id as string;
    expect(await sessions(userId)).toHaveLength(0);
    expect(await assurances(userId)).toHaveLength(0);
    const rejected = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    expect(rejected.statusCode, rejected.body).toBe(403);
    expect(rejected.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });
    expect(await sessions(userId)).toHaveLength(0);
    expect(await assurances(userId)).toHaveLength(0);
    const verificationMail = mail.find((message) => message.to === email);
    expect(verificationMail).toBeDefined();
    const url = verificationMail?.text.match(
      /http:\/\/localhost:3001\/api\/auth\/verify-email\?\S+/,
    )?.[0];
    if (!url) throw new Error("Missing verification URL in captured production mail");
    const target = new URL(url);
    const verified = await request(`${target.pathname}${target.search}`);
    expect([200, 302], verified.body).toContain(verified.statusCode);
    const signout = await request("/api/auth/sign-out", {}, cookies(verified));
    expect(signout.statusCode, signout.body).toBe(200);
    const signin = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    expect(signin.statusCode, signin.body).toBe(200);
    return { userId, cookie: cookies(signin) };
  }

  it("records the address Fastify resolved, never a forwarded one from an untrusted peer", async () => {
    const email = "client-address-fixture@example.test";
    const { userId } = await verifiedUser(email);
    const { getIP } = await import("better-auth/api");
    const { trustProxyConfig } = await import("./server-wiring");
    // What Better Auth's own rate limiter keys on, read from the very request
    // the bridge hands to the real handler.
    const limiterAddresses: Array<string | null> = [];
    const proxied = Fastify({
      trustProxy: trustProxyConfig({ TRUST_PROXY_RANGES: "uniquelocal" }),
    });
    await proxied.register(authRoute, {
      authHandler: (authRequest) => {
        limiterAddresses.push(getIP(authRequest, auth.options));
        return auth.handler(authRequest);
      },
      authUiOrigin: "http://localhost:3000",
    });
    await proxied.ready();
    const signIn = (remoteAddress: string, forwarded: Record<string, string>) =>
      proxied.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        remoteAddress,
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3000",
          "user-agent": "auth-postgres-fixture",
          ...forwarded,
        },
        payload: { email, password: PASSWORD },
      });
    const newestAddress = async () => {
      const rows = await sessions(userId);
      return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]?.ipAddress;
    };
    try {
      const forged = await signIn("10.231.0.5", {
        "x-forwarded-for": "198.51.100.66",
        "x-openmapx-client-address": "198.51.100.67",
      });
      expect(forged.statusCode, forged.body).toBe(200);
      expect(await newestAddress()).toBe("10.231.0.5");
      expect(limiterAddresses.at(-1)).toBe("10.231.0.5");

      const viaProxy = await signIn("172.18.0.4", { "x-forwarded-for": "198.51.100.23" });
      expect(viaProxy.statusCode, viaProxy.body).toBe(200);
      expect(await newestAddress()).toBe("198.51.100.23");
      expect(limiterAddresses.at(-1)).toBe("198.51.100.23");
    } finally {
      await proxied.close();
    }
  });

  it("requires email verification, stores password assurance and projects the session through the bridge", async () => {
    const email = "password-fixture@example.test";
    const { userId, cookie } = await verifiedUser(email);
    const [storedUser] = await fixture.db.select().from(user).where(eq(user.id, userId));
    expect(storedUser).toMatchObject({ email, emailVerified: true });
    const [credential] = await fixture.db.select().from(account).where(eq(account.userId, userId));
    expect(credential).toMatchObject({ providerId: "credential", accountId: userId });
    expect(credential?.password).toBeTruthy();
    expect(credential?.password).not.toBe(PASSWORD);
    const [storedSession] = await sessions(userId);
    expect(storedSession).toBeDefined();
    expect(await assurances(userId)).toEqual([
      expect.objectContaining({
        sessionId: storedSession?.id,
        userId,
        method: "password",
        authenticatedAt: expect.any(Date),
      }),
    ]);
    const projected = await request("/api/auth/get-session", undefined, cookie);
    expect(projected.statusCode).toBe(200);
    expect(projected.headers["cache-control"]).toContain("no-store");
    expect(projected.json()).toMatchObject({
      user: { id: userId },
      session: { id: storedSession?.id, userId },
    });
    for (const field of ["token", "ipAddress", "userAgent"])
      expect(projected.json().session).not.toHaveProperty(field);
    const rejected = await request("/api/auth/sign-in/email", {
      email,
      password: "wrong-password",
    });
    expect(rejected.statusCode).toBe(401);
    expect(await sessions(userId)).toHaveLength(1);
    expect(await assurances(userId)).toHaveLength(1);
  });

  it("grants TOTP and recovery assurance only after completing real MFA", async () => {
    const email = "mfa-fixture@example.test";
    const { userId, cookie } = await verifiedUser(email);
    const enabled = await request("/api/auth/two-factor/enable", { password: PASSWORD }, cookie);
    expect(enabled.statusCode, enabled.body).toBe(200);
    const [backupCode] = enabled.json().backupCodes;
    assert(typeof backupCode === "string", "enrollment returned no backup code");
    const [factor] = await fixture.db.select().from(twoFactor).where(eq(twoFactor.userId, userId));
    if (!factor) throw new Error("MFA did not persist enrollment");
    const secret = await symmetricDecrypt({ key: SECRET, data: factor.secret });
    const code = (await auth.api.generateTOTP({ body: { secret } })).code;
    const enrolled = await request("/api/auth/two-factor/verify-totp", { code }, cookie);
    expect(enrolled.statusCode, enrolled.body).toBe(200);
    const enrollmentCookie = cookies(enrolled) || cookie;
    expect(
      (await fixture.db.select().from(user).where(eq(user.id, userId)))[0]?.twoFactorEnabled,
    ).toBe(true);
    await request("/api/auth/sign-out", {}, enrollmentCookie);

    for (const method of ["totp", "backup-code"] as const) {
      const signin = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
      expect(signin.statusCode, signin.body).toBe(200);
      expect(signin.json()).toMatchObject({ twoFactorRedirect: true });
      expect(await sessions(userId)).toHaveLength(0);
      expect(await assurances(userId)).toHaveLength(0);
      const challengeCookie = cookies(signin);
      const invalid = await request(
        `/api/auth/two-factor/verify-${method}`,
        { code: "invalid-code" },
        challengeCookie,
      );
      expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
      expect(await sessions(userId)).toHaveLength(0);
      expect(await assurances(userId)).toHaveLength(0);
      const valid = await request(
        `/api/auth/two-factor/verify-${method}`,
        {
          code:
            method === "totp"
              ? (await auth.api.generateTOTP({ body: { secret } })).code
              : backupCode,
        },
        challengeCookie,
      );
      expect(valid.statusCode, valid.body).toBe(200);
      const [completed] = await sessions(userId);
      expect(completed).toBeDefined();
      expect(await assurances(userId)).toEqual([
        expect.objectContaining({
          sessionId: completed?.id,
          userId,
          method: method === "totp" ? "password_totp" : "password_recovery",
        }),
      ]);
      await request("/api/auth/sign-out", {}, cookies(valid));
    }
  });
  async function enrolledTotpUser(email: string) {
    const { userId, cookie } = await verifiedUser(email);
    const enabled = await request("/api/auth/two-factor/enable", { password: PASSWORD }, cookie);
    expect(enabled.statusCode, enabled.body).toBe(200);
    const [factor] = await fixture.db.select().from(twoFactor).where(eq(twoFactor.userId, userId));
    if (!factor) throw new Error("MFA did not persist enrollment");
    const secret = await symmetricDecrypt({ key: SECRET, data: factor.secret });
    const totp = async () => (await auth.api.generateTOTP({ body: { secret } })).code;
    const enrolled = await request(
      "/api/auth/two-factor/verify-totp",
      { code: await totp() },
      cookie,
    );
    expect(enrolled.statusCode, enrolled.body).toBe(200);
    await request("/api/auth/sign-out", {}, cookies(enrolled) || cookie);
    expect(await sessions(userId)).toHaveLength(0);
    return { userId, totp };
  }

  function mailedCode(to: string) {
    const message = mail.findLast((candidate) => candidate.to === to);
    // The code stands alone on its line, in groups of up to four digits.
    const code = message?.text.match(/^\d{1,4}(?: \d{1,4})*$/m)?.[0].replaceAll(" ", "");
    if (!code) throw new Error(`Missing one-time code in captured mail to ${to}`);
    return code;
  }

  it("refuses every email-only route that would bypass an enrolled TOTP factor", async () => {
    const email = "otp-bypass-fixture@example.test";
    const { userId } = await enrolledTotpUser(email);
    const mailBefore = mail.length;

    for (const type of ["sign-in", "email-verification", "forget-password"])
      expect(
        (await request("/api/auth/email-otp/send-verification-otp", { email, type })).statusCode,
      ).toBe(404);

    // A code minted server-side stands in for one read from the mailbox.
    const signInCode = await auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
    for (const path of [
      "/api/auth/sign-in/email-otp",
      "/api/auth/sign-in/email-otp/",
      "/api/auth/sign-in/email-otp?via=query",
      "/api/auth/sign-in//email-otp",
      "/api/auth/Sign-In/Email-OTP",
      "/api/auth/sign-in%2Femail-otp",
      "/api/auth/sign-in/%65mail-otp",
    ]) {
      const response = await request(path, { email, otp: signInCode });
      expect(response.statusCode, `${path}: ${response.body}`).toBeGreaterThanOrEqual(400);
      expect(await sessions(userId), path).toHaveLength(0);
    }
    await expect(auth.api.signInEmailOTP({ body: { email, otp: signInCode } })).rejects.toThrow();
    expect(await sessions(userId)).toHaveLength(0);

    // Neither unused code route tells a guesser whether a code is right.
    const resetCode = await auth.api.createVerificationOTP({
      body: { email, type: "forget-password" },
    });
    for (const [path, body] of [
      [
        "/api/auth/email-otp/check-verification-otp",
        { email, type: "forget-password", otp: resetCode },
      ],
      ["/api/auth/forget-password/email-otp", { email }],
    ] as const)
      expect((await request(path, body)).statusCode, path).toBe(404);

    const verificationCode = await auth.api.createVerificationOTP({
      body: { email, type: "email-verification" },
    });
    const verified = await request("/api/auth/email-otp/verify-email", {
      email,
      otp: verificationCode,
    });
    expect(verified.statusCode, verified.body).toBe(404);
    expect(await sessions(userId)).toHaveLength(0);

    const signin = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    expect(signin.json()).toMatchObject({ twoFactorRedirect: true });
    const challengeCookie = cookies(signin);
    const sent = await request("/api/auth/two-factor/send-otp", {}, challengeCookie);
    expect(sent.statusCode, sent.body).toBe(404);
    const otpVerified = await request(
      "/api/auth/two-factor/verify-otp",
      { code: "123456" },
      challengeCookie,
    );
    expect(otpVerified.statusCode, otpVerified.body).toBe(404);
    expect(await sessions(userId)).toHaveLength(0);
    expect(mail.length).toBe(mailBefore);
  });

  it("refuses to enroll email codes as the second factor", async () => {
    const email = "otp-enroll-fixture@example.test";
    const { userId, cookie } = await verifiedUser(email);
    const enabled = await request(
      "/api/auth/two-factor/enable",
      { password: PASSWORD, method: "otp" },
      cookie,
    );
    expect(enabled.statusCode, enabled.body).toBe(400);
    expect((await fixture.db.select().from(user).where(eq(user.id, userId)))[0]).toMatchObject({
      twoFactorEnabled: false,
    });
  });

  it.each([
    [
      "to the link's callback",
      "http://localhost:3000/after-verification",
      "http://localhost:3000/after-verification",
    ],
    // Better Auth puts its default callback, `/`, into a link requested without one.
    ["to the default callback", undefined, "/"],
  ])(
    "verifies a TOTP user's address from the link and redirects %s without a session",
    async (_label, callbackURL, location) => {
      const email = `link-${callbackURL ? "callback" : "plain"}-fixture@example.test`;
      const { userId } = await enrolledTotpUser(email);
      // Fixture input: an enrolled account whose address became unverified, as
      // when an administrator turns verification on after enrollment.
      await fixture.db.update(user).set({ emailVerified: false }).where(eq(user.id, userId));
      const requested = await request("/api/auth/send-verification-email", {
        email,
        ...(callbackURL ? { callbackURL } : {}),
      });
      expect(requested.statusCode, requested.body).toBe(200);
      const url = mail
        .findLast((message) => message.to === email)
        ?.text.match(/http:\/\/localhost:3001\/api\/auth\/verify-email\?\S+/)?.[0];
      if (!url) throw new Error("Missing verification URL in captured production mail");
      const target = new URL(url);
      const visited = await request(`${target.pathname}${target.search}`);
      expect(visited.statusCode, visited.body).toBe(302);
      expect(visited.headers.location).toBe(location);
      expect(cookies(visited)).not.toContain("session_token");
      expect(await sessions(userId)).toHaveLength(0);
      expect((await fixture.db.select().from(user).where(eq(user.id, userId)))[0]).toMatchObject({
        emailVerified: true,
      });
    },
  );

  it("finds an account by another spelling of its address for messages as for the sign-in", async () => {
    const email = "spelling.fixture+maps@gmail.com";
    const typed = "spellingfixture@gmail.com";
    const { userId } = await verifiedUser(email);
    await fixture.db.update(user).set({ emailVerified: false }).where(eq(user.id, userId));
    const signin = await request("/api/auth/sign-in/email", { email: typed, password: PASSWORD });
    expect(signin.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });

    for (const path of ["send-verification-email", "request-password-reset"]) {
      mail.length = 0;
      const requested = await request(`/api/auth/${path}`, { email: typed });
      expect(requested.statusCode, requested.body).toBe(200);
      expect(mail.map(({ to }) => to)).toEqual([email]);
    }
  });

  it("returns a provider attempt it does not know to the web app", async () => {
    const returned = await request("/api/auth/callback/openstreetmap?code=fixture&state=unknown");
    expect(returned.headers.location).toBe("http://localhost:3000/?error=state_mismatch");
  });

  it("keeps email codes for password reset and email change on a TOTP account", async () => {
    const email = "otp-recovery-fixture@example.test";
    const changedEmail = "otp-recovery-changed@example.test";
    const replacement = "replacement-password-5678";
    const { userId, totp } = await enrolledTotpUser(email);

    const reset = await request("/api/auth/email-otp/request-password-reset", { email });
    expect(reset.statusCode, reset.body).toBe(200);
    const applied = await request("/api/auth/email-otp/reset-password", {
      email,
      otp: mailedCode(email),
      password: replacement,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(await sessions(userId)).toHaveLength(0);

    const signin = await request("/api/auth/sign-in/email", { email, password: replacement });
    expect(signin.json()).toMatchObject({ twoFactorRedirect: true });
    expect(await sessions(userId)).toHaveLength(0);
    const completed = await request(
      "/api/auth/two-factor/verify-totp",
      { code: await totp() },
      cookies(signin),
    );
    expect(completed.statusCode, completed.body).toBe(200);
    const session = cookies(completed);

    const change = await request(
      "/api/auth/email-otp/request-email-change",
      { newEmail: changedEmail },
      session,
    );
    expect(change.statusCode, change.body).toBe(200);
    const changed = await request(
      "/api/auth/email-otp/change-email",
      { newEmail: changedEmail, otp: mailedCode(changedEmail) },
      session,
    );
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await fixture.db.select().from(user).where(eq(user.id, userId)))[0]).toMatchObject({
      email: changedEmail,
      emailVerified: true,
    });
    const notices = mail.filter(
      (message) =>
        message.to === email && message.text.includes(en.account.emailChangeNotice.subject),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).not.toContain(changedEmail);
  });

  it("removes the emailed codes Better Auth stored for an account when the account is deleted", async () => {
    const email = "otp-erasure-fixture@example.test";
    const changedEmail = "otp-erasure-changed@example.test";
    const otherEmail = `prefix-${email}`;
    const { userId, cookie } = await verifiedUser(email);
    for (const type of [
      "sign-in",
      "email-verification",
      "forget-password",
      "change-email",
    ] as const)
      await auth.api.createVerificationOTP({ body: { email: email.toUpperCase(), type } });
    await auth.api.createVerificationOTP({ body: { email: otherEmail, type: "sign-in" } });
    const change = await request(
      "/api/auth/email-otp/request-email-change",
      { newEmail: changedEmail },
      cookie,
    );
    expect(change.statusCode, change.body).toBe(200);
    const codes = async () =>
      (
        await fixture.sql<{ identifier: string }[]>`
          SELECT identifier FROM verification
          WHERE identifier LIKE '%otp-erasure-%'`
      )
        .map((row) => row.identifier)
        .sort();
    expect(await codes()).toEqual(
      [
        `change-email-otp-${email}`,
        `change-email-otp-${userId}:${changedEmail}`,
        `email-verification-otp-${email}`,
        `forget-password-otp-${email}`,
        `sign-in-otp-${email}`,
        `sign-in-otp-${otherEmail}`,
      ].sort(),
    );

    await fixture.sql`DELETE FROM "user" WHERE id = ${userId}`;

    expect(await codes()).toEqual([`sign-in-otp-${otherEmail}`]);
  });

  async function ageAssurance(userId: string) {
    await fixture.db
      .update(sessionAuthAssurance)
      .set({ authenticatedAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(sessionAuthAssurance.userId, userId));
  }

  async function osmSignIn() {
    const started = await request("/api/auth/sign-in/social", {
      provider: "openstreetmap",
      callbackURL: "http://localhost:3000/",
    });
    expect(started.statusCode, started.body).toBe(200);
    const authorization = new URL(started.json().url as string);
    const redirect = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    const callback = await request(
      `${redirect.pathname}?code=fixture-code&state=${authorization.searchParams.get("state")}`,
      undefined,
      cookies(started),
    );
    expect(callback.statusCode, callback.body).toBe(302);
    expect(callback.headers.location).not.toContain("error");
    const [owner] = await fixture.db.select().from(user).where(eq(user.email, "4242@osm.invalid"));
    if (!owner) throw new Error("OpenStreetMap sign-in created no account");
    return { userId: owner.id, cookie: cookies(callback) };
  }

  function expectRefusal(
    response: Awaited<ReturnType<typeof request>>,
    label: string,
    status: number,
    code: string,
  ) {
    expect(response.statusCode, `${label}: ${response.body}`).toBe(status);
    expect(response.json(), label).toMatchObject({ code });
  }

  it("refuses credential changes from a stale session and allows them after a new sign-in", async () => {
    const email = "stale-session-fixture@example.test";
    const { userId, cookie } = await verifiedUser(email);
    await ageAssurance(userId);
    const mailBefore = mail.length;

    // Every gated path is requested, so a renamed library path shows up here.
    for (const [path, body] of [
      ["/api/auth/email-otp/request-email-change", { newEmail: "stale-new@example.test" }],
      ["/api/auth/email-otp/change-email", { newEmail: "stale-new@example.test", otp: "123456" }],
      ["/api/auth/change-email", { newEmail: "stale-new@example.test" }],
      ["/api/auth/delete-user", { password: PASSWORD }],
      ["/api/auth/delete-user/callback?token=x", undefined],
      ["/api/auth/passkey/generate-register-options", undefined],
      ["/api/auth/passkey/verify-registration", { response: {} }],
      ["/api/auth/passkey/delete-passkey", { id: "missing-passkey" }],
      ["/api/auth/unlink-account", { providerId: "openstreetmap" }],
      [
        "/api/auth/link-social",
        {
          provider: "openstreetmap",
          callbackURL: "http://localhost:3000/",
          disableRedirect: true,
        },
      ],
    ] as const) {
      expectRefusal(await request(path, body, cookie), path, 401, "FRESH_SIGN_IN_REQUIRED");
    }
    expect(mail.length).toBe(mailBefore);
    // A password no longer substitutes for a recent sign-in.
    expect((await fixture.db.select().from(user).where(eq(user.id, userId)))[0]?.email).toBe(email);

    const signin = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    expect(signin.statusCode, signin.body).toBe(200);
    const options = await request(
      "/api/auth/passkey/generate-register-options",
      undefined,
      cookies(signin),
    );
    expect(options.statusCode, options.body).toBe(200);
  });

  it("refuses impersonation sessions on credential routes", async () => {
    const admin = await verifiedUser("impersonating-admin@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
    const targetEmail = "impersonated-target@example.test";
    const target = await verifiedUser(targetEmail);

    const impersonated = await request(
      "/api/auth/admin/impersonate-user",
      { userId: target.userId },
      admin.cookie,
    );
    expect(impersonated.statusCode, impersonated.body).toBe(200);
    const cookie = cookies(impersonated);

    for (const [path, body] of [
      ["/api/auth/email-otp/request-email-change", { newEmail: "taken-over@example.test" }],
      ["/api/auth/delete-user", {}],
      ["/api/auth/passkey/generate-register-options", undefined],
      [
        "/api/auth/change-password",
        { currentPassword: PASSWORD, newPassword: "impersonator-password-9999" },
      ],
      [
        "/api/auth/link-social",
        {
          provider: "openstreetmap",
          callbackURL: "http://localhost:3000/",
          disableRedirect: true,
        },
      ],
    ] as const) {
      expectRefusal(await request(path, body, cookie), path, 403, "IMPERSONATION_NOT_ALLOWED");
    }
    expect(
      (await fixture.db.select().from(user).where(eq(user.id, target.userId)))[0],
    ).toMatchObject({ email: targetEmail });
  });

  it("ends an account's other sessions when its password changes, and keeps the current one", async () => {
    const email = "password-change@example.test";
    const { userId, cookie } = await verifiedUser(email);
    const other = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    expect(await sessions(userId)).toHaveLength(2);
    const newPassword = "changed-password-1234";

    const refused = await request(
      "/api/auth/change-password",
      { currentPassword: "not-the-password", newPassword },
      cookie,
    );
    expect(refused.statusCode, refused.body).toBe(400);
    expect(await sessions(userId)).toHaveLength(2);

    // Without its sessions ended, the password must not change either.
    await fixture.sql.unsafe(`
      CREATE FUNCTION refuse_session_delete() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'refused by fixture'; END $$;
      CREATE TRIGGER refuse_session_delete BEFORE DELETE ON session
        FOR EACH ROW EXECUTE FUNCTION refuse_session_delete();`);
    try {
      const failed = await request(
        "/api/auth/change-password",
        { currentPassword: PASSWORD, newPassword },
        cookie,
      );
      expect(failed.statusCode, failed.body).toBe(500);
    } finally {
      await fixture.sql.unsafe("DROP FUNCTION refuse_session_delete() CASCADE");
    }
    expect(await sessions(userId)).toHaveLength(2);

    const changed = await request(
      "/api/auth/change-password",
      { currentPassword: PASSWORD, newPassword },
      cookie,
    );
    expect(changed.statusCode, changed.body).toBe(200);
    const [remaining, ...others] = await sessions(userId);
    expect(others).toEqual([]);
    expect(cookie).toContain(encodeURIComponent(remaining?.token ?? "missing"));
    expect((await assurances(userId)).map((row) => row.sessionId)).toContain(remaining?.id);
    const ended = await request("/api/auth/get-session", undefined, cookies(other));
    expect(ended.json()).toBeNull();

    // A caller that asks Better Auth to rotate its session keeps the new one.
    const rotated = await request(
      "/api/auth/change-password",
      { currentPassword: newPassword, newPassword: PASSWORD, revokeOtherSessions: true },
      cookie,
    );
    expect(rotated.statusCode, rotated.body).toBe(200);
    const current = await request("/api/auth/get-session", undefined, cookies(rotated));
    expect(current.json()).toMatchObject({ user: { id: userId } });
    expect(await sessions(userId)).toHaveLength(1);
  });

  it("signs out another device, whose cookie is refused from then on", async () => {
    const email = "signed-in-devices@example.test";
    const { userId, cookie } = await verifiedUser(email);
    const [own] = await sessions(userId);
    const other = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    const otherCookie = cookies(other);
    expect((await request("/api/me/sessions", undefined, otherCookie)).statusCode).toBe(200);

    const otherId = (await sessions(userId)).find(({ id }) => id !== own?.id)?.id;
    const ended = await server.inject({
      method: "DELETE",
      url: `/api/me/sessions/${otherId}`,
      headers: { host: "localhost:3001", origin: "http://localhost:3000", cookie },
    });
    expect(ended.statusCode, ended.body).toBe(200);

    expect((await request("/api/me/sessions", undefined, otherCookie)).statusCode).toBe(401);
    const list = await request("/api/me/sessions", undefined, cookie);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().sessions).toEqual([expect.objectContaining({ id: own?.id, current: true })]);
  });

  it("ends the sessions an administrator impersonates when that administrator loses access", async () => {
    const operator = await verifiedUser("impersonation-operator@example.test");
    const support = await verifiedUser("impersonation-support@example.test");
    const target = await verifiedUser("impersonation-subject@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, operator.userId));
    const ownSessions = (await sessions(target.userId)).length;

    const { changeAccountRole } = await import("./account/account-mutations");
    const succeeds = async (...input: Parameters<typeof request>) => {
      const response = await request(...input);
      expect(response.statusCode, `${input[0]}: ${response.body}`).toBe(200);
    };
    const endings: Record<string, () => Promise<unknown>> = {
      ban: () => succeeds("/api/auth/admin/ban-user", { userId: support.userId }, operator.cookie),
      "role change": () =>
        changeAccountRole({
          actorId: operator.userId,
          userId: support.userId,
          role: "user",
          expectedRole: "admin",
          idempotencyKey: "impersonation-role-change",
        }),
      "revoked sessions": () =>
        succeeds(
          "/api/auth/admin/revoke-user-sessions",
          { userId: support.userId },
          operator.cookie,
        ),
      "password reset": async () => {
        await succeeds("/api/auth/request-password-reset", {
          email: "impersonation-support@example.test",
          redirectTo: "http://localhost:3000/reset",
        });
        const token = mail
          .findLast((message) => message.to === "impersonation-support@example.test")
          ?.text.match(/reset-password\/([^?\s]+)/)?.[1];
        await succeeds("/api/auth/reset-password", { token, newPassword: PASSWORD });
      },
    };
    for (const [ending, end] of Object.entries(endings)) {
      await fixture.db
        .update(user)
        .set({ role: "admin", banned: false })
        .where(eq(user.id, support.userId));
      const signin = await request("/api/auth/sign-in/email", {
        email: "impersonation-support@example.test",
        password: PASSWORD,
      });
      const impersonated = await request(
        "/api/auth/admin/impersonate-user",
        { userId: target.userId },
        cookies(signin),
      );
      expect(impersonated.statusCode, `${ending}: ${impersonated.body}`).toBe(200);
      expect(await sessions(target.userId), ending).toHaveLength(ownSessions + 1);

      await end();
      expect(await sessions(support.userId), ending).toEqual([]);
      const remaining = await sessions(target.userId);
      expect(remaining, ending).toHaveLength(ownSessions);
      expect(
        remaining.every((row) => row.impersonatedBy === null),
        ending,
      ).toBe(true);
    }
  });

  it("shows a shared trip only as long as the sign-in that shared it", async () => {
    const { sharedTrip, startTripShare } = await import("./services/trip-shares");
    const operator = await verifiedUser("trip-share-operator@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, operator.userId));
    const email = "trip-share-traveller@example.test";
    const { userId } = await verifiedUser(email);
    const signIn = async () =>
      cookies(await request("/api/auth/sign-in/email", { email, password: PASSWORD }));
    const succeeds = async (...input: Parameters<typeof request>) => {
      const response = await request(...input);
      expect(response.statusCode, `${input[0]}: ${response.body}`).toBe(200);
    };
    const asOperator = (path: string) =>
      succeeds(`/api/auth/admin/${path}`, { userId }, operator.cookie);

    const endings: [string, (cookie: string, sessionId: string) => Promise<unknown>][] = [
      ["signing out", (cookie) => succeeds("/api/auth/sign-out", {}, cookie)],
      [
        "signing it out on another device",
        async (_cookie, sessionId) => {
          const response = await server.inject({
            method: "DELETE",
            url: `/api/me/sessions/${sessionId}`,
            headers: {
              host: "localhost:3001",
              origin: "http://localhost:3000",
              cookie: await signIn(),
            },
          });
          expect(response.statusCode, response.body).toBe(200);
        },
      ],
      ["revoked sessions", () => asOperator("revoke-user-sessions")],
      [
        "expiry",
        (_cookie, sessionId) =>
          fixture.db
            .update(session)
            .set({ expiresAt: new Date(Date.now() - 1) })
            .where(eq(session.id, sessionId)),
      ],
      [
        "a password change on another device",
        async () =>
          succeeds(
            "/api/auth/change-password",
            { currentPassword: PASSWORD, newPassword: PASSWORD },
            await signIn(),
          ),
      ],
      [
        "a password reset",
        async () => {
          await succeeds("/api/auth/request-password-reset", {
            email,
            redirectTo: "http://localhost:3000/reset",
          });
          const token = mail
            .findLast((message) => message.to === email)
            ?.text.match(/reset-password\/([^?\s]+)/)?.[1];
          await succeeds("/api/auth/reset-password", { token, newPassword: PASSWORD });
        },
      ],
      [
        "a ban",
        async () => {
          await asOperator("ban-user");
          await asOperator("unban-user");
        },
      ],
      ["the account's deletion", () => asOperator("remove-user")],
    ];
    for (const [ending, end] of endings) {
      const cookie = await signIn();
      const sessionId = (await sessions(userId)).find(({ token }) =>
        cookie.includes(encodeURIComponent(token)),
      )?.id;
      if (!sessionId) throw new Error(`No sign-in before ${ending}`);
      const share = await startTripShare({ userId, sessionId, name: "Traveller" });
      if (typeof share === "string") throw new Error(`${share} before ${ending}`);
      expect(await sharedTrip(share.token), ending).toMatchObject({ status: "waiting" });
      await end(cookie, sessionId);
      expect(await sharedTrip(share.token), ending).toBeNull();
    }
    expect(
      await startTripShare({ userId, sessionId: "deleted", name: "Traveller" }),
      "a sign-in that is gone",
    ).toBe("signed-out");
  });

  it("leaves no impersonated session that was opened while the administrator's own was ended", async () => {
    const operator = await verifiedUser("impersonation-race-operator@example.test");
    const supportEmail = "impersonation-race-support@example.test";
    const support = await verifiedUser(supportEmail);
    const target = await verifiedUser("impersonation-race-subject@example.test");
    await fixture.db
      .update(user)
      .set({ role: "admin" })
      .where(inArray(user.id, [operator.userId, support.userId]));
    const own = await sessions(target.userId);
    const impersonate = (cookie: string) =>
      request("/api/auth/admin/impersonate-user", { userId: target.userId }, cookie);
    const waiting = () =>
      vi.waitFor(async () => {
        const [blocked] = await fixture.db.execute<{ count: number }>(
          sql`select count(*)::int as count from pg_stat_activity
            where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`,
        );
        expect(blocked?.count).toBe(1);
      }, 10_000);

    // Its own session is being deleted: opened before that looks for impersonations.
    let ending: ReturnType<typeof request> | undefined;
    await fixture.db.transaction(async (holding) => {
      await holding
        .select()
        .from(session)
        .where(eq(session.userId, support.userId))
        .for("key share");
      ending = request(
        "/api/auth/admin/revoke-user-sessions",
        { userId: support.userId },
        operator.cookie,
      );
      await waiting();
      const opened = await impersonate(support.cookie);
      expect(opened.statusCode, opened.body).toBe(200);
    });
    expect((await ending)?.statusCode).toBe(200);
    expect(await sessions(support.userId)).toEqual([]);
    expect(await sessions(target.userId)).toEqual(own);

    // Its own session is deleted but not committed: opened after that looked for them.
    const { endAccountSessions } = await import("./account/account-sessions");
    const signin = await request("/api/auth/sign-in/email", {
      email: supportEmail,
      password: PASSWORD,
    });
    let opening: ReturnType<typeof request> | undefined;
    await fixture.db.transaction(async (deleting) => {
      await endAccountSessions(deleting, support.userId);
      opening = impersonate(cookies(signin));
      await waiting();
    });
    const refused = await opening;
    expect(refused?.statusCode, refused?.body).toBe(401);
    expect(refused?.cookies).toEqual([]);
    expect(await sessions(target.userId)).toEqual(own);
  });

  it("mints one-time tokens only from server calls", async () => {
    const { cookie } = await verifiedUser("one-time-token@example.test");

    const direct = await request("/api/auth/one-time-token/generate", undefined, cookie);
    expect(direct.statusCode, direct.body).toBe(400);
    expect(direct.json()).toMatchObject({ message: "Client requests are disabled" });

    const generated = await auth.api.generateOneTimeToken({ headers: new Headers({ cookie }) });
    expect(typeof generated.token).toBe("string");

    const verified = await request("/api/auth/one-time-token/verify", { token: generated.token });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(
      verified.cookies.some((entry) => entry.name.includes("session_token") && entry.value),
    ).toBe(true);
  });

  it("refuses reserved .invalid addresses at sign-up without revealing existing placeholders", async () => {
    // Fixture input: the account an OpenStreetMap sign-in would already own.
    await fixture.db.insert(user).values({
      id: "existing-osm-placeholder",
      name: "Existing Mapper",
      email: "777@osm.invalid",
      emailVerified: false,
    });
    for (const email of [
      "777@osm.invalid",
      "778@osm.invalid",
      "779@mapillary.invalid",
      "Person@OSM.INVALID",
      "person@invalid",
      "person@deeper.example.invalid",
    ]) {
      const response = await request("/api/auth/sign-up/email", {
        email,
        name: "Squatter",
        password: PASSWORD,
      });
      expect(response.statusCode, `${email}: ${response.body}`).toBe(400);
      expect(response.json(), email).toMatchObject({ code: "INVALID_EMAIL" });
    }
    const rows = await fixture.db.select({ email: user.email }).from(user);
    expect(rows.map((row) => row.email.toLowerCase()).filter((e) => e.endsWith("invalid"))).toEqual(
      ["777@osm.invalid"],
    );
  });

  it("refuses reserved .invalid addresses for email change and administrator creation", async () => {
    const email = "invalid-change-fixture@example.test";
    const { userId, cookie } = await verifiedUser(email);
    const mailBefore = mail.length;
    for (const [path, body] of [
      ["/api/auth/email-otp/request-email-change", { newEmail: "9000@osm.invalid" }],
      ["/api/auth/email-otp/change-email", { newEmail: "9000@osm.invalid", otp: "123456" }],
      ["/api/auth/change-email", { newEmail: "9000@osm.invalid" }],
    ] as const) {
      const response = await request(path, body, cookie);
      expect(response.statusCode, `${path}: ${response.body}`).toBe(400);
      expect(response.json(), path).toMatchObject({ code: "INVALID_EMAIL" });
    }
    expect(mail.length).toBe(mailBefore);
    expect((await fixture.db.select().from(user).where(eq(user.id, userId)))[0]?.email).toBe(email);

    await expect(
      auth.api.createUser({
        body: { email: "9001@osm.invalid", name: "Created", password: PASSWORD },
      }),
    ).rejects.toMatchObject({ body: { code: "INVALID_EMAIL" } });
    expect(
      await fixture.db.select().from(user).where(eq(user.email, "9001@osm.invalid")),
    ).toHaveLength(0);
  });

  it("still creates the OpenStreetMap placeholder address on a first provider sign-in", async () => {
    const started = await request("/api/auth/sign-in/social", {
      provider: "openstreetmap",
      callbackURL: "http://localhost:3000/",
    });
    expect(started.statusCode, started.body).toBe(200);
    const authorization = new URL(started.json().url as string);
    const redirect = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    const callback = await request(
      `${redirect.pathname}?code=fixture-code&state=${authorization.searchParams.get("state")}`,
      undefined,
      cookies(started),
    );
    expect(callback.statusCode, callback.body).toBe(302);
    expect(callback.headers.location).not.toContain("error");
    const [created] = await fixture.db
      .select()
      .from(user)
      .where(eq(user.email, "4242@osm.invalid"));
    expect(created).toMatchObject({ name: "Fixture Mapper", emailVerified: false });
    expect(await sessions(created?.id ?? "")).toHaveLength(1);
  });

  // These reuse the OpenStreetMap identity of the test above, so they run after it.
  it("allows OpenStreetMap scope upgrades of a linked account without a new sign-in", async () => {
    const { userId, cookie } = await osmSignIn();
    await ageAssurance(userId);
    const upgraded = await request(
      "/api/auth/link-social",
      {
        provider: "openstreetmap",
        callbackURL: "http://localhost:3000/",
        disableRedirect: true,
        scopes: ["openid", "read_prefs", "write_api"],
      },
      cookie,
    );
    expect(upgraded.statusCode, upgraded.body).toBe(200);
    expect(upgraded.json()).toMatchObject({ url: expect.any(String) });
  });

  it("lets an impersonated session last no longer than the administrator's own", async () => {
    const operator = await verifiedUser("impersonation-expiry@example.test");
    const target = await verifiedUser("impersonation-expiry-subject@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, operator.userId));
    const impersonate = async () => {
      const response = await request(
        "/api/auth/admin/impersonate-user",
        { userId: target.userId },
        operator.cookie,
      );
      expect(response.statusCode, response.body).toBe(200);
      return new Date(response.json().session.expiresAt).getTime();
    };
    const hour = 60 * 60_000;
    expect(Math.abs((await impersonate()) - Date.now() - hour)).toBeLessThan(60_000);

    const expiresAt = new Date(Date.now() + hour / 6);
    await fixture.db.update(session).set({ expiresAt }).where(eq(session.userId, operator.userId));
    expect(await impersonate()).toBe(expiresAt.getTime());
    const stored = await sessions(target.userId);
    expect(stored.map((row) => row.expiresAt.getTime())).toContain(expiresAt.getTime());
  });

  it("keeps provider and session tokens on the server", async () => {
    const { userId, cookie } = await osmSignIn();
    const [linked] = await auth.api.listUserAccounts({ headers: new Headers({ cookie }) });
    assert.isDefined(linked);
    const body = { accountId: linked.id };

    for (const [path, payload] of [
      ["/api/auth/get-access-token", body],
      ["/api/auth/get-access-token/", body],
      ["/api/auth//get-access-token", body],
      ["/api/auth/Get-Access-Token", body],
      ["/api/auth/get%2Daccess%2Dtoken", body],
      ["/api/auth/refresh-token", body],
      [`/api/auth/account-info?accountId=${linked.id}`, undefined],
      ["/api/auth/token", undefined],
      ["/api/auth/list-sessions", undefined],
      ["/api/auth/revoke-session", { token: "any" }],
      ["/api/auth/revoke-sessions", {}],
      ["/api/auth/revoke-other-sessions", {}],
    ] as const) {
      const response = await request(path, payload, cookie);
      expect(response.statusCode, `${path}: ${response.body}`).toBe(404);
      expect(response.body, path).not.toContain("fixture-osm-access-token");
    }
    const current = await request("/api/auth/get-session", undefined, cookie);
    expect(current.json()).toMatchObject({ user: { id: userId } });
    expect(current.headers).not.toHaveProperty("set-auth-jwt");

    for (const call of [{ body, headers: new Headers({ cookie }) }, { body: { ...body, userId } }])
      expect((await auth.api.getAccessToken(call)).accessToken).toBe("fixture-osm-access-token");
  });

  /** Whether restoring an older backup would erase `userId` again. */
  function erasedOnRestore(userId: string) {
    return isErasedSubject(readErasureJournal(journal, journalKey), journalKey, userId);
  }

  it("lets a federated OpenStreetMap account delete itself after a fresh provider sign-in", async () => {
    const fresh = await osmSignIn();
    const before = readErasureJournal(journal, journalKey);
    const deleted = await request("/api/auth/delete-user", {}, fresh.cookie);
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await fixture.db.select().from(user).where(eq(user.id, fresh.userId))).toHaveLength(0);
    const after = readErasureJournal(journal, journalKey);
    expect(after.requests).toHaveLength(before.requests.length + 1);
    expect([...after.completedReceiptIds]).toContain(after.requests.at(-1)?.receiptId);
    expect(erasedOnRestore(fresh.userId)).toBe(true);

    const stale = await osmSignIn();
    await ageAssurance(stale.userId);
    expectRefusal(
      await request("/api/auth/delete-user", {}, stale.cookie),
      "/api/auth/delete-user",
      401,
      "FRESH_SIGN_IN_REQUIRED",
    );
    expect(await fixture.db.select().from(user).where(eq(user.id, stale.userId))).toHaveLength(1);
  });

  /**
   * An extension schema whose rows about `userId` cascade from the account,
   * with a refusing key on them that another migration could have added. A
   * deferred key refuses only when its check runs, at the latest at COMMIT.
   */
  async function blockingExtension(userId: string, { deferred = false } = {}) {
    const refusal = deferred ? "deferrable initially deferred" : "on delete restrict";
    await fixture.sql.unsafe(`
      drop schema if exists ext_blocker cascade;
      create schema ext_blocker;
      create table ext_blocker.t (id int primary key, uid text references public."user"(id) on delete cascade);
      create table ext_blocker.s (tid int, constraint s_t foreign key (tid) references ext_blocker.t(id) ${refusal});
    `);
    await fixture.sql`insert into ext_blocker.t values (1, ${userId})`;
    await fixture.sql`insert into ext_blocker.s values (1)`;
  }

  async function blockedDeletionItems() {
    return fixture.sql<{ key: string; title: string; detail: string }[]>`
      select key, title, detail from attention_item
      where starts_with(key, 'account-deletion-blocked:')`;
  }

  async function clearBlockingExtension() {
    await fixture.sql.unsafe(
      "drop schema if exists ext_blocker cascade; delete from attention_item where starts_with(key, 'account-deletion-blocked:')",
    );
  }

  function expectBlockedDeletion(
    response: Awaited<ReturnType<typeof request>>,
    error: { mock: { calls: unknown[][] } },
  ) {
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: "EXTENSION_BLOCKS_ACCOUNT_DELETION" });
    expect(error.mock.calls).toContainEqual([
      { integrationId: "blocker", schema: "ext_blocker", table: "s", constraint: "s_t" },
      "An extension's foreign key refused an account deletion",
    ]);
  }

  it("answers a person's deletion that an extension's key refuses with a conflict, keeps the account and tells the operator", async () => {
    const { processLogger } = await import("./process-logger");
    const error = vi.spyOn(processLogger, "error");
    const fresh = await osmSignIn();
    try {
      await blockingExtension(fresh.userId);
      const sessionsBefore = await sessions(fresh.userId);
      expect(sessionsBefore.length).toBeGreaterThan(0);

      const deleted = await request("/api/auth/delete-user", {}, fresh.cookie);

      expectBlockedDeletion(deleted, error);
      expect(await fixture.db.select().from(user).where(eq(user.id, fresh.userId))).toHaveLength(1);
      expect((await sessions(fresh.userId)).map(({ id }) => id).sort()).toEqual(
        sessionsBefore.map(({ id }) => id).sort(),
      );
      expect(
        (await request("/api/auth/get-session", undefined, fresh.cookie)).json(),
      ).toMatchObject({ user: { id: fresh.userId } });
      expect(erasedOnRestore(fresh.userId)).toBe(false);
      expect(await blockedDeletionItems()).toEqual([
        expect.objectContaining({ title: "blocker blocks account deletion" }),
      ]);
    } finally {
      error.mockRestore();
      await clearBlockingExtension();
    }
  });

  it("answers an administrator's removal that an extension's key refuses with a conflict and keeps the account", async () => {
    const { processLogger } = await import("./process-logger");
    const error = vi.spyOn(processLogger, "error");
    const admin = await verifiedUser("blocked-removal-admin@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
    const target = await verifiedUser("blocked-removal-target@example.test");
    try {
      await blockingExtension(target.userId);
      const sessionsBefore = await sessions(target.userId);

      const removed = await request(
        "/api/auth/admin/remove-user",
        { userId: target.userId },
        admin.cookie,
      );

      expectBlockedDeletion(removed, error);
      expect(await fixture.db.select().from(user).where(eq(user.id, target.userId))).toHaveLength(
        1,
      );
      expect((await sessions(target.userId)).map(({ id }) => id).sort()).toEqual(
        sessionsBefore.map(({ id }) => id).sort(),
      );
      expect(erasedOnRestore(target.userId)).toBe(false);
      expect(await blockedDeletionItems()).toEqual([
        expect.objectContaining({ title: "blocker blocks account deletion" }),
      ]);
    } finally {
      error.mockRestore();
      await clearBlockingExtension();
    }
  });

  it("answers a deletion that an extension's deferred key refuses with a conflict and journals no request", async () => {
    const { processLogger } = await import("./process-logger");
    const error = vi.spyOn(processLogger, "error");
    const fresh = await osmSignIn();
    try {
      await blockingExtension(fresh.userId, { deferred: true });
      const sessionsBefore = await sessions(fresh.userId);
      const requestsBefore = readErasureJournal(journal, journalKey).requests.length;

      const deleted = await request("/api/auth/delete-user", {}, fresh.cookie);

      expectBlockedDeletion(deleted, error);
      expect(await fixture.db.select().from(user).where(eq(user.id, fresh.userId))).toHaveLength(1);
      expect((await sessions(fresh.userId)).map(({ id }) => id).sort()).toEqual(
        sessionsBefore.map(({ id }) => id).sort(),
      );
      expect(readErasureJournal(journal, journalKey).requests).toHaveLength(requestsBefore);
      expect(erasedOnRestore(fresh.userId)).toBe(false);
      expect(await blockedDeletionItems()).toEqual([
        expect.objectContaining({ title: "blocker blocks account deletion" }),
      ]);
    } finally {
      error.mockRestore();
      await clearBlockingExtension();
    }
  });

  /**
   * Runs `remove` while another holder keeps the erasure journal's lock, so
   * the request for the deletion cannot be written.
   */
  async function withJournalLocked<T>(remove: () => Promise<T>): Promise<T> {
    const lock = `${journal}.lock`;
    mkdirSync(lock);
    try {
      return await remove();
    } finally {
      rmdirSync(lock);
    }
  }

  it("rolls a person's deletion back when its erasure request cannot be journalled", async () => {
    const { userId, cookie } = await verifiedUser("unjournalled-deletion@example.test");
    const sessionsBefore = await sessions(userId);
    expect(sessionsBefore.length).toBeGreaterThan(0);
    const journalBefore = readFileSync(journal);

    const deleted = await withJournalLocked(() =>
      request("/api/auth/delete-user", { password: PASSWORD }, cookie),
    );

    expect(deleted.statusCode, deleted.body).toBeGreaterThanOrEqual(400);
    expect(await fixture.db.select().from(user).where(eq(user.id, userId))).toHaveLength(1);
    expect((await sessions(userId)).map(({ id }) => id).sort()).toEqual(
      sessionsBefore.map(({ id }) => id).sort(),
    );
    expect(readFileSync(journal).equals(journalBefore)).toBe(true);
  });

  it("rolls an administrator's removal back when its erasure request cannot be journalled", async () => {
    const admin = await verifiedUser("unjournalled-removal-admin@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, admin.userId));
    const target = await verifiedUser("unjournalled-removal-target@example.test");
    const sessionsBefore = await sessions(target.userId);
    expect(sessionsBefore.length).toBeGreaterThan(0);
    const journalBefore = readFileSync(journal);

    const removed = await withJournalLocked(() =>
      request("/api/auth/admin/remove-user", { userId: target.userId }, admin.cookie),
    );

    expect(removed.statusCode, removed.body).toBeGreaterThanOrEqual(400);
    expect(await fixture.db.select().from(user).where(eq(user.id, target.userId))).toHaveLength(1);
    expect((await sessions(target.userId)).map(({ id }) => id).sort()).toEqual(
      sessionsBefore.map(({ id }) => id).sort(),
    );
    expect(readFileSync(journal).equals(journalBefore)).toBe(true);
  });

  it("lets a signed-in operator register and rotate the Dawarich client using the host instructions", async () => {
    const { userId, cookie } = await verifiedUser("dawarich-operator@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, userId));
    const { managedOAuthClientMatchesExpected } = await import(
      "./services/dawarich/provisioning-contract"
    );
    const publicOrigin = "https://timeline.example.test";
    const registered = await request(
      "/api/auth/oauth2/create-client",
      {
        client_name: "OpenMapX Managed Dawarich",
        client_uri: publicOrigin,
        software_id: "openmapx-managed-dawarich",
        software_version: "1.25.0",
        redirect_uris: [`${publicOrigin}/users/auth/openid_connect/callback`],
        token_endpoint_auth_method: "client_secret_basic",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: "openid profile email",
        application_type: "web",
      },
      cookie,
    );
    expect(registered.statusCode).toBeLessThan(300);
    const client = registered.json();
    expect(client.client_secret).toEqual(expect.any(String));
    const listed = await request("/api/auth/oauth2/get-clients", undefined, cookie);
    expect(listed.statusCode).toBe(200);
    expect(
      managedOAuthClientMatchesExpected(
        listed.json().find((entry: { client_id: string }) => entry.client_id === client.client_id),
        publicOrigin,
      ),
    ).toBe(true);
    const rotated = await request(
      "/api/auth/oauth2/client/rotate-secret",
      { client_id: client.client_id },
      cookie,
    );
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().client_secret).toEqual(expect.any(String));
    const updated = await request(
      "/api/auth/oauth2/update-client",
      { client_id: client.client_id, update: { redirect_uris: client.redirect_uris } },
      cookie,
    );
    expect(updated.statusCode, updated.body).toBe(200);
    expect(rotated.json().client_secret).not.toBe(client.client_secret);
    const [persisted] = await fixture.db
      .select()
      .from(oauthClient)
      .where(eq(oauthClient.clientId, client.client_id));
    expect(persisted?.clientSecret).toBe(
      createHash("sha256").update(rotated.json().client_secret).digest("base64url"),
    );
    const audited = await fixture.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, client.client_id))
      .orderBy(asc(adminAuditLog.createdAt));
    expect(audited.map(({ action, actorUserId }) => [action, actorUserId])).toEqual([
      ["oauth_client.create", userId],
      ["oauth_client.secret.rotate", userId],
      ["oauth_client.update", userId],
    ]);
    const redirectUris = [{ host: "timeline.example.test", digest: expect.any(String) }];
    expect(audited.map(({ details }) => details)).toEqual([
      { name: "OpenMapX Managed Dawarich", redirectUris },
      null,
      { redirectUris },
    ]);
    expect(JSON.stringify(audited)).not.toContain(client.client_secret);
    expect(JSON.stringify(audited)).not.toContain(rotated.json().client_secret);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: `${publicOrigin}/users/auth/openid_connect/callback`,
      scope: "openid profile email",
      state: "fixture-state",
      nonce: "fixture-nonce",
    });
    const refused = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    expect(String(refused.headers.location)).toContain("error=");
    query.set("code_challenge", randomBytes(32).toString("base64url"));
    query.set("code_challenge_method", "S256");
    const authorization = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    expect(authorization.statusCode).toBe(302);
    expect(new URL(String(authorization.headers.location), BASE_URL).pathname).toBe(
      "/auth/oidc/consent",
    );
  });

  it("persists managed OIDC consent and signed PKCE tokens while rejecting invalid and reused codes", async () => {
    const email = "oidc-fixture@example.test";
    const { userId, cookie } = await verifiedUser(email);
    // Administrator provisioning is a fixture input; client creation and all
    // subsequent protocol state still go through the production endpoints.
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, userId));
    const client = await auth.api.adminCreateOAuthClient({
      headers: new Headers({ cookie }),
      body: {
        client_name: "Disposable managed service",
        redirect_uris: [REDIRECT_URI],
        scope: "openid profile email",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_basic",
        require_pkce: true,
        skip_consent: false,
      },
    });
    const clientSecret = client.client_secret;
    if (!clientSecret) throw new Error("Missing one-time managed client secret");
    const [storedClient] = await fixture.db
      .select()
      .from(oauthClient)
      .where(eq(oauthClient.clientId, client.client_id));
    expect(storedClient).toMatchObject({
      userId: null,
      referenceId: "openmapx-managed-services",
      requirePKCE: true,
      skipConsent: false,
    });
    expect(storedClient?.clientSecret).toBe(
      createHash("sha256").update(clientSecret).digest("base64url"),
    );
    const [activeSession] = await sessions(userId);
    const verifier = randomBytes(48).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      scope: "openid profile email",
      state: "fixture-state",
      nonce: "fixture-nonce",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const authorization = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    expect(authorization.statusCode, authorization.body).toBe(302);
    const consentPage = new URL(String(authorization.headers.location), BASE_URL);
    expect(consentPage.pathname).toBe("/auth/oidc/consent");
    expect(consentPage.searchParams.get("sig")).toBeTruthy();
    const consent = await request(
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: consentPage.searchParams.toString() },
      cookie,
    );
    expect(consent.statusCode, consent.body).toBe(200);
    const callback = new URL(consent.json().url);
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe("fixture-state");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();
    const [storedConsent] = await fixture.db
      .select()
      .from(oauthConsent)
      .where(eq(oauthConsent.clientId, client.client_id));
    expect(storedConsent).toMatchObject({ userId, scopes: ["openid", "profile", "email"] });

    const exchange = async (authorizationCode: string, codeVerifier: string) =>
      server.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        headers: {
          host: "localhost:3001",
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${Buffer.from(`${client.client_id}:${clientSecret}`).toString("base64")}`,
        },
        payload: new URLSearchParams({
          grant_type: "authorization_code",
          code: authorizationCode,
          redirect_uri: REDIRECT_URI,
          code_verifier: codeVerifier,
        }).toString(),
      });
    const wrongVerifier = await exchange(code ?? "", `${verifier}-wrong`);
    // RFC 7636 section 4.6: a verifier that does not match is an invalid grant.
    expect(wrongVerifier.statusCode, wrongVerifier.body).toBe(400);
    expect(wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });
    expect(
      await fixture.db
        .select()
        .from(oauthAccessToken)
        .where(eq(oauthAccessToken.clientId, client.client_id)),
    ).toHaveLength(0);

    // A failed verifier consumes its authorization code in the installed
    // provider; obtain another authorization after the real consent is saved.
    const authorized = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    expect(authorized.statusCode, authorized.body).toBe(302);
    const validCode = new URL(String(authorized.headers.location)).searchParams.get("code");
    if (!validCode) throw new Error("Missing authorization code after consent");
    const token = await exchange(validCode, verifier);
    expect(token.statusCode, token.body).toBe(200);
    expect(token.headers["cache-control"]).toContain("no-store");
    const tokens = token.json() as { access_token: string; id_token: string };
    const [persistedToken] = await fixture.db
      .select()
      .from(oauthAccessToken)
      .where(eq(oauthAccessToken.clientId, client.client_id));
    expect(persistedToken).toMatchObject({
      userId,
      sessionId: activeSession?.id,
      scopes: ["openid", "profile", "email"],
    });
    expect(persistedToken?.token).toBe(
      createHash("sha256").update(tokens.access_token).digest("base64url"),
    );
    const keys = await request("/api/auth/jwks");
    expect(keys.statusCode, keys.body).toBe(200);
    const [encodedHeader, encodedClaims, encodedSignature] = tokens.id_token.split(".");
    if (!encodedHeader || !encodedClaims || !encodedSignature)
      throw new Error("Missing signed ID token");
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString());
    expect(header.alg).toBe("EdDSA");
    const key = keys.json().keys.find((candidate: { kid: string }) => candidate.kid === header.kid);
    expect(key).toBeDefined();
    const publicKey = createPublicKey({ key, format: "jwk" });
    const signature = Buffer.from(encodedSignature, "base64url");
    expect(
      verify(null, Buffer.from(`${encodedHeader}.${encodedClaims}`), publicKey, signature),
    ).toBe(true);
    expect(
      verify(null, Buffer.from(`${encodedHeader}.${encodedClaims}tampered`), publicKey, signature),
    ).toBe(false);
    const claims = JSON.parse(Buffer.from(encodedClaims, "base64url").toString());
    expect(claims).toMatchObject({
      iss: `${BASE_URL}/api/auth`,
      aud: client.client_id,
      sub: userId,
      nonce: "fixture-nonce",
    });
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    const userInfoFor = (accessToken: string) =>
      server.inject({
        method: "GET",
        url: "/api/auth/oauth2/userinfo",
        headers: { host: "localhost:3001", authorization: `Bearer ${accessToken}` },
      });
    const userInfo = await userInfoFor(tokens.access_token);
    expect(userInfo.statusCode, userInfo.body).toBe(200);
    expect(userInfo.json()).toMatchObject({
      sub: userId,
      email,
      email_verified: true,
      name: "Fixture User",
    });
    const reused = await exchange(validCode, verifier);
    expect(reused.statusCode, reused.body).toBeGreaterThanOrEqual(400);
    expect(reused.json()).toHaveProperty("error");
    const unknown = await exchange("invalid-authorization-code", verifier);
    expect(unknown.statusCode, unknown.body).toBeGreaterThanOrEqual(400);
    expect(unknown.json()).toHaveProperty("error");

    // A new password ends the session a token came from, and the token with it.
    const renewed = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    const nextCode = new URL(String(renewed.headers.location)).searchParams.get("code");
    const { access_token: accessToken } = (await exchange(nextCode ?? "", verifier)).json();
    expect((await userInfoFor(accessToken)).statusCode).toBe(200);
    const signin = await request("/api/auth/sign-in/email", { email, password: PASSWORD });
    const changed = await request(
      "/api/auth/change-password",
      { currentPassword: PASSWORD, newPassword: "changed-password-1234" },
      cookies(signin),
    );
    expect(changed.statusCode, changed.body).toBe(200);
    const afterwards = await userInfoFor(accessToken);
    expect(afterwards.statusCode, afterwards.body).toBe(401);
  });

  // A backup leaves the signing keys out, and a cookie sign-in never reads
  // them, so the first key request after a restore must create one.
  it("issues a new key when jwks is empty after a restore", async () => {
    const { userId, cookie } = await verifiedUser("jwks-restore@example.test");
    await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, userId));
    await fixture.db.delete(jwks);

    const keys = await request("/api/auth/jwks");
    expect(keys.statusCode, keys.body).toBe(200);
    const published = keys.json().keys as (JsonWebKey & { kid: string })[];
    expect(published).toHaveLength(1);
    const [key] = published;
    if (!key) throw new Error("Missing published signing key");
    const stored = await fixture.db.select().from(jwks);
    expect(stored.map((row) => row.id)).toEqual([key.kid]);

    const client = await auth.api.adminCreateOAuthClient({
      headers: new Headers({ cookie }),
      body: {
        client_name: "Restored managed service",
        redirect_uris: [REDIRECT_URI],
        scope: "openid profile email",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_basic",
        require_pkce: true,
        skip_consent: true,
      },
    });
    const clientSecret = client.client_secret;
    if (!clientSecret) throw new Error("Missing one-time managed client secret");
    const verifier = randomBytes(48).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      scope: "openid profile email",
      state: "restore-state",
      nonce: "restore-nonce",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const authorization = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    expect(authorization.statusCode, authorization.body).toBe(302);
    const code = new URL(String(authorization.headers.location)).searchParams.get("code");
    if (!code) throw new Error("Missing authorization code for a client without consent");
    const token = await server.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: {
        host: "localhost:3001",
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${client.client_id}:${clientSecret}`).toString("base64")}`,
      },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }).toString(),
    });
    expect(token.statusCode, token.body).toBe(200);
    const [encodedHeader, encodedClaims, encodedSignature] = (
      token.json() as { id_token: string }
    ).id_token.split(".");
    if (!encodedHeader || !encodedClaims || !encodedSignature)
      throw new Error("Missing signed ID token");
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString());
    expect(header.kid).toBe(key.kid);
    const publicKey = createPublicKey({ key, format: "jwk" });
    expect(
      verify(
        null,
        Buffer.from(`${encodedHeader}.${encodedClaims}`),
        publicKey,
        Buffer.from(encodedSignature, "base64url"),
      ),
    ).toBe(true);
  });
});
