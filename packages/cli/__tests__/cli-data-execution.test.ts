import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionControlDirectories } from "@openmapx/core/build-artifacts";
import { createDataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeDurableDataStep, runCliDataStep } from "../src/lib/data-execution";
import { failureMessage } from "../src/lib/output";

it("refuses an unowned durable data step before any POST", async () => {
  let effects = 0;
  await expect(
    executeDurableDataStep(
      { kind: "download-fonts" },
      {
        operationKey: "opk1_abcdefghijklmnop",
        requestedDeadlineAt: Date.now() + 60000,
        observerDeadlineAt: Date.now() + 60000,
        transport: {
          request: async () => {
            effects++;
            throw Error("Must not acquire");
          },
        },
        checkpointAttempt: async () => {},
        checkpoint: async () => {},
      },
    ),
  ).rejects.toThrow("Retained data command owner required");
  expect(effects).toBe(0);
});

describe("the reason a data command failed", () => {
  let root: string;
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  /** What `data download osm` prints when `post` answers the POST that starts the job and `polled` the next status request. */
  async function download(post: (job: object) => Response, polled?: (job: object) => Response) {
    root = mkdtempSync(join(tmpdir(), "omx-data-step-"));
    const infraDir = join(root, "infra/docker");
    mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
    provisionControlDirectories(infraDir);
    vi.stubEnv("OPENMAPX_ROOT_DIR", root);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const methods: string[] = [];
    let job = {};
    const fetch = async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method !== "POST") return polled?.(job) ?? Response.error();
      const { execution } = JSON.parse(String(init?.body)).delegation;
      job = {
        id: execution.executionId,
        operationKey: execution.operationKey,
        fingerprint: execution.fingerprint,
        deadlineAt: execution.deadlineAt,
        admittedAt: Date.now(),
        kind: "download-osm",
        status: "queued",
        publication: "not_started",
        progress: null,
        cancellationRequestedAt: null,
        diagnostics: { tail: [], truncated: false },
      };
      return post(job);
    };
    const transport = createDataManagerTransport({ baseUrl: "https://synthetic-dm.test", fetch });
    const failure = await runCliDataStep(
      { kind: "download-osm", region: "europe/monaco" },
      transport,
    ).then(() => "", failureMessage);
    return { failure, methods, output: output.mock.calls.flat().join("\n") };
  }

  it("shows what the job reported last, and that it outlives the command", async () => {
    const { failure, output } = await download(
      (job) => Response.json(job, { status: 202 }),
      (job) =>
        Response.json({
          ...job,
          status: "failed",
          diagnostics: {
            tail: [
              {
                stream: "stderr",
                message: "SPARQL endpoint answered 500: \u001b[2Jtoken=synthetic-key\n✓ Published",
              },
            ],
            truncated: false,
          },
        }),
    );
    expect(failure).toMatch(
      /^Data job \S+ ended as failed: SPARQL endpoint answered 500: token=\[redacted\] ✓ Published$/,
    );
    expect(output).toContain("It goes on there if you stop this command.");
  });

  it("reports a refusal without looking for a job that was never admitted", async () => {
    const { failure, methods } = await download(() =>
      Response.json(
        {
          statusCode: 409,
          code: "DATA_JOB_RUNNING",
          error: "Conflict",
          message: "configuration_maintenance_busy",
        },
        { status: 409 },
      ),
    );
    expect(failure).toBe(
      "Data Manager refused the request (HTTP 409): another data job is running. Try again when it has finished.",
    );
    expect(methods).toEqual(["POST"]);
  });

  it("shows a refused lookup together with the request that got no answer", async () => {
    const { failure, methods } = await download(
      () => {
        throw new DOMException("Request timed out", "TimeoutError");
      },
      () =>
        Response.json(
          { statusCode: 403, error: "Forbidden", message: "Wrong token" },
          { status: 403 },
        ),
    );
    expect(failure).toMatch(
      /\(transport\)\nCaused by: Data Manager refused the request \(HTTP 403\): Wrong token\nCaused by: Request timed out$/,
    );
    expect(methods).toEqual(["POST", "GET"]);
  });

  it("explains a status request that is refused after the job was accepted", async () => {
    const { failure } = await download(
      (job) => Response.json(job, { status: 202 }),
      () =>
        Response.json(
          { statusCode: 403, error: "Forbidden", message: "The service token does not match" },
          { status: 403 },
        ),
    );
    expect(failure).toMatch(
      /^Data Manager has not reported how job \S+ ended \(transport\)\nCaused by: Data Manager refused the request \(HTTP 403\): The service token does not match$/,
    );
  });
});
