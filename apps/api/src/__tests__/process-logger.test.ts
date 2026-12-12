import { afterEach, describe, expect, it, vi } from "vitest";
import { runInIntegrationScope } from "../integration-scope";
import { processLogger, stdoutLogger } from "../process-logger";
import { appLogger } from "../services/app-logger";
import { createIntegrationLogger } from "../utils/integration-logger";

afterEach(() => vi.restoreAllMocks());

describe("process logger", () => {
  it("bounds the final record across request children and application fields at both sinks", () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const add = vi.spyOn(appLogger, "add");
    let logger = processLogger.child({ correlationId: "first" });
    for (let i = 0; i < 20; i++) logger = logger.child({ [`field${i}`]: "x".repeat(2048) });
    logger.info({ extra: "y".repeat(2048) }, "bounded");

    const { level, time, hostname, pid, msg, ...metadata } = JSON.parse(written.join(""));
    expect({ level, time, hostname, pid, msg }).toMatchObject({ level: 30, msg: "bounded" });
    expect(metadata.correlationId).toBe("first");
    expect(Buffer.byteLength(JSON.stringify(metadata))).toBeLessThanOrEqual(16 * 1024);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ metadata }));
  });

  it("keeps stdout-only warnings out of the admin log", () => {
    const add = vi.spyOn(appLogger, "add");
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const fields = { integrationId: "demo", code: "erase_failed", errorClass: "TypeError" };
    stdoutLogger.warn(fields, "Extension erasure failed");
    expect(JSON.parse(written.join(""))).toMatchObject(fields);
    expect(add).not.toHaveBeenCalled();
  });

  it("redacts a credential in a raw error's URL before it reaches stdout", () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });

    processLogger.info(
      {
        component: "test",
        err: new Error("GET https://user:hunter2@provider.example/v1?api_key=s3cr3t failed"),
      },
      "Upstream request failed",
    );

    const output = written.join("");
    expect(output).toContain("Upstream request failed");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("s3cr3t");
  });

  it("names the integration whose code is running", () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });

    runInIntegrationScope({ integrationId: "demo", isBuiltIn: false, revoked: false }, () =>
      processLogger.child({ reqId: "r1" }).warn("Inside the integration"),
    );
    processLogger.warn("Outside any integration");

    const [inside, outside] = written.map((line) => JSON.parse(line));
    expect(inside).toMatchObject({ integrationId: "demo", msg: "Inside the integration" });
    expect(outside).not.toHaveProperty("integrationId");
  });

  it("names the integration once in a line the integration's own logger writes", () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const log = createIntegrationLogger("demo", { log: processLogger } as never);

    runInIntegrationScope({ integrationId: "demo", isBuiltIn: false, revoked: false }, () =>
      log.warn("Through ctx.log"),
    );

    const [line] = written.map((chunk) => JSON.parse(chunk));
    expect(line).toMatchObject({ integration: "demo", msg: "Through ctx.log" });
    expect(line).not.toHaveProperty("integrationId");
  });
});
