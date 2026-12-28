import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
  createTransport: vi.fn(() => ({ sendMail: vi.fn().mockResolvedValue({}) })),
}));
vi.mock("nodemailer", () => ({ createTransport: transport.createTransport }));
const database = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
vi.mock("../../db", () => ({ db: database }));
vi.mock("../../services/secrets", async (original) => ({
  ...(await original<object>()),
  decrypt: (row: { revision: number }) => String(row.revision),
}));
vi.mock("../../redis", () => ({ redis: {} }));

const { mailFailureReason, sendMail, sendViaSmtp, smtpTransportSecurity } = await import(
  "../email"
);
const { resolveSetting } = await import("../../services/settings");

const config: Parameters<typeof sendViaSmtp>[1] = {
  provider: "smtp",
  from: "OpenMapX <noreply@example.com>",
  smtp: { host: "mail.example.test", port: 587, security: "starttls", user: "u", pass: "p" },
  emaillabs: { appKey: "", secretKey: "", smtpAccount: "" },
  lettermint: { apiToken: "" },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("SMTP connection security", () => {
  it("maps each mode to the nodemailer options it names", () => {
    expect(smtpTransportSecurity("starttls")).toEqual({
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
    });
    expect(smtpTransportSecurity("tls")).toEqual({
      secure: true,
      requireTLS: false,
      ignoreTLS: false,
    });
    expect(smtpTransportSecurity("none")).toEqual({
      secure: false,
      requireTLS: false,
      ignoreTLS: true,
    });
  });

  it("refuses to send unencrypted by default", async () => {
    await sendViaSmtp({ to: "person@example.test", subject: "s", text: "t" }, config);
    expect(transport.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ secure: false, requireTLS: true, ignoreTLS: false }),
    );
  });

  it("treats an empty SMTP_SECURITY as unset, as Compose passes it", async () => {
    vi.stubEnv("SMTP_SECURITY", "");
    expect(await resolveSetting("smtp.security", { database: null })).toBe("starttls");
  });

  it("reads tls and none from the environment", async () => {
    vi.stubEnv("SMTP_SECURITY", "tls");
    expect(await resolveSetting("smtp.security", { database: null })).toBe("tls");
    vi.stubEnv("SMTP_SECURITY", "none");
    expect(await resolveSetting("smtp.security", { database: null })).toBe("none");
  });

  it("refuses a value that is not a mode, naming the variable", async () => {
    vi.stubEnv("SMTP_SECURITY", "true");
    await expect(resolveSetting("smtp.security", { database: null })).rejects.toThrow(
      /SMTP_SECURITY is invalid/,
    );
  });
});

describe("SMTP login", () => {
  /** A relay that offers AUTH, accepts mail without it and records each command. */
  async function startRelay(answerLogin = (_line: string) => "235 Authenticated") {
    const commands: string[] = [];
    const server = createServer((socket) => {
      let inMessage = false;
      let buffered = "";
      socket.write("220 relay.example.test ESMTP\r\n");
      socket.on("data", (chunk) => {
        const lines = (buffered + chunk).split("\r\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (inMessage) {
            if (line !== ".") continue;
            inMessage = false;
            socket.write("250 Accepted\r\n");
            continue;
          }
          const command = line.split(/[ :]/, 1)[0] ?? "";
          commands.push(command);
          if (command === "EHLO") socket.write("250-relay.example.test\r\n250 AUTH PLAIN\r\n");
          else if (command === "AUTH") socket.write(`${answerLogin(line)}\r\n`);
          else if (command === "DATA") {
            inMessage = true;
            socket.write("354 Go ahead\r\n");
          } else if (command === "QUIT") socket.end("221 Bye\r\n");
          else socket.write("250 OK\r\n");
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return { commands, server, port: (server.address() as AddressInfo).port };
  }

  it.each([
    { name: "sends without logging in when no username is set", user: "", pass: "", login: false },
    { name: "logs in when a username is set", user: "u", pass: "p", login: true },
  ])("$name", async ({ user, pass, login }) => {
    const nodemailer = await vi.importActual<typeof import("nodemailer")>("nodemailer");
    transport.createTransport.mockImplementationOnce(nodemailer.createTransport as never);
    const relay = await startRelay();
    try {
      await sendViaSmtp(
        { to: "person@example.test", subject: "s", text: "t" },
        {
          ...config,
          smtp: { host: "127.0.0.1", port: relay.port, security: "none", user, pass },
        },
      );
    } finally {
      relay.server.close();
    }
    expect(relay.commands).toContain("DATA");
    expect(relay.commands.includes("AUTH")).toBe(login);
  });

  it("gives the answer of a server that refuses the login, without the password it repeats", async () => {
    const nodemailer = await vi.importActual<typeof import("nodemailer")>("nodemailer");
    transport.createTransport.mockImplementationOnce(nodemailer.createTransport as never);
    const pass = "synthetic-password";
    const relay = await startRelay((line) => `535 5.7.8 Refused: ${line} ${btoa(pass)} ${pass}`);
    const smtp = { ...config.smtp, host: "127.0.0.1", port: relay.port, pass };
    const refused = { ...config, smtp: { ...smtp, security: "none" as const } };
    const error = await sendViaSmtp(
      { to: "person@example.test", subject: "s", text: "t" },
      refused,
    ).catch((caught: unknown) => caught);
    relay.server.close();

    expect(mailFailureReason(error, refused)).toBe(
      "Invalid login: 535 5.7.8 Refused: AUTH PLAIN *** *** ***",
    );
  });
});

it("keeps the SMTP host and password together across a rotation and closes before delivery", async () => {
  for (const key of ["SMTP_HOST", "SMTP_PASSWORD", "EMAILLABS_APP_KEY", "LETTERMINT_API_TOKEN"])
    vi.stubEnv(key, "");
  vi.stubEnv("SMTP_USER", "mailer");
  let revision = 1;
  let open = false;
  const reader = (snapshot?: number) => ({
    select: (fields?: { value?: unknown }) => ({
      from: () => {
        if (fields && !fields.value) return [{ key: "smtp.password" }];
        return {
          where: async () => {
            const current = snapshot ?? revision;
            if (!fields) return [{ key: "smtp.password", revision: current }];
            revision++;
            return [{ key: "smtp.host", value: `mail${current}.example.test` }];
          },
        };
      },
    }),
  });
  database.select.mockImplementation(reader().select);
  database.transaction.mockImplementation(async (run, options) => {
    expect(options).toMatchObject({ isolationLevel: "repeatable read", accessMode: "read only" });
    open = true;
    const result = await run(reader(revision));
    open = false;
    return result;
  });
  transport.createTransport.mockImplementationOnce(() => {
    expect(open).toBe(false);
    return { sendMail: vi.fn().mockResolvedValue({}) };
  });
  await sendMail({ to: "person@example.test", subject: "s", text: "t" });
  expect(transport.createTransport).toHaveBeenCalledWith(
    expect.objectContaining({
      host: "mail1.example.test",
      auth: expect.objectContaining({ pass: "1" }),
    }),
  );
  expect(database.select).not.toHaveBeenCalled();
});
