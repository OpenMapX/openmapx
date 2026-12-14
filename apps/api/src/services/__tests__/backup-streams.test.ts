import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient: () => ({}),
  executeAndWait: mocks.execute,
}));

const RECIPIENT = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
const STREAM_ID = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const CAPABILITY = "bkcap1.body.signature";
const BYTES = Buffer.alloc(24_264, 42);
const result = {
  streamId: STREAM_ID,
  capability: CAPABILITY,
  contentLength: BYTES.length,
  encrypted: true,
  recipients: [RECIPIENT],
  manifestSha256: "c".repeat(64),
  manifest: {
    name: "b1",
    createdAt: "2026-11-25T10:00:00.000Z",
    expiresAt: "2126-11-25T10:00:00.000Z",
    scope: "instance",
    labels: {},
    release: null,
  },
};

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-streams-"));
  writeFileSync(join(directory, "token"), "agent-token\n", { mode: 0o600 });
  vi.stubEnv("OPS_AGENT_URL", "https://agent.invalid");
  vi.stubEnv("OPS_AGENT_TOKEN_FILE", join(directory, "token"));
  mocks.execute.mockResolvedValue(result);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

it("opens the stream through the agent and reads it with the capability", async () => {
  const seen: { url?: string; headers?: IncomingHttpHeaders }[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(BYTES.length),
    });
    response.end(BYTES);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("OPS_AGENT_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { openBackupStream } = await import("../backup-streams");
  const signal = new AbortController().signal;
  const stream = await openBackupStream("b1", signal);
  expect(mocks.execute).toHaveBeenCalledWith(
    {},
    { kind: "backup.export.open", backupId: "b1" },
    expect.stringMatching(/^opk1_/),
    { signal },
  );
  expect(stream).toMatchObject({
    contentLength: BYTES.length,
    encrypted: true,
    recipients: [RECIPIENT],
    manifestSha256: "c".repeat(64),
    manifest: result.manifest,
  });
  // The capability stays inside the service; no caller can log it by accident.
  expect(JSON.stringify(stream)).not.toContain(CAPABILITY);
  const bytes = await stream.read(collect, signal);
  expect(bytes).toEqual(BYTES);
  expect(seen).toEqual([
    {
      url: `/v1/backup-streams/${STREAM_ID}`,
      headers: expect.objectContaining({
        authorization: "Bearer agent-token",
        "x-openmapx-backup-capability": CAPABILITY,
      }),
    },
  ]);
});

it.each([0, 1, 1024, 4096, 7680])(
  "refuses a %i byte descriptor without disclosing the capability or keys",
  async (contentLength) => {
    const { openBackupStream } = await import("../backup-streams");
    mocks.execute.mockResolvedValueOnce({ ...result, contentLength });
    const failure = await openBackupStream("b1", new AbortController().signal).catch(
      (error: Error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toContain(CAPABILITY);
    expect(String(failure)).not.toContain(RECIPIENT);
  },
);

it("uses a new operation key for every open", async () => {
  const { openBackupStream } = await import("../backup-streams");
  await openBackupStream("b1", new AbortController().signal);
  await openBackupStream("b1", new AbortController().signal);
  const [first, second] = mocks.execute.mock.calls.map((call) => call[2]);
  expect(first).not.toBe(second);
});

it("asks the agent for nothing when its token cannot be read", async () => {
  vi.stubEnv("OPS_AGENT_TOKEN_FILE", join(directory, "missing"));
  const { openBackupStream } = await import("../backup-streams");
  await expect(openBackupStream("b1", new AbortController().signal)).rejects.toThrow(
    "Ops agent configuration is unavailable",
  );
  expect(mocks.execute).not.toHaveBeenCalled();
});
