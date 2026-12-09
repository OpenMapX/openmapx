import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const undiciRequest = vi.hoisted(() => vi.fn());
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  request: undiciRequest,
}));

import {
  BACKUP_STREAM_BODY_TIMEOUT_MS,
  BackupStreamTransportError,
  withBackupStream,
} from "./backup-stream-client";

const input = {
  baseUrl: "http://openmapx-ops-agent:8080/",
  apiToken: "api-token",
  streamId: "0193a8f2-7c4e-4d21-9b3f-5e8a1c2d4f60",
  capability: "bkcap1.body.signature",
};

function respond(statusCode: number, bytes: Buffer, contentType = "application/octet-stream") {
  const body = Readable.from([bytes]);
  undiciRequest.mockResolvedValueOnce({
    statusCode,
    headers: { "content-type": contentType },
    body,
  });
  return body;
}

async function text(body: ReadableStream<Uint8Array>): Promise<string> {
  return Buffer.from(await new Response(body).arrayBuffer()).toString("utf8");
}

beforeEach(() => {
  undiciRequest.mockReset();
});

describe("withBackupStream", () => {
  it("reads with an hour of body timeout", async () => {
    respond(200, Buffer.from("portable"));
    await withBackupStream(input, async () => {});
    expect(BACKUP_STREAM_BODY_TIMEOUT_MS).toBe(3_600_000);
    expect(undiciRequest).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ bodyTimeout: 3_600_000, headersTimeout: 30_000 }),
    );
  });

  it("sends the API token and the capability to the stream's route and hands over the body", async () => {
    respond(200, Buffer.from("portable bytes"));
    await expect(withBackupStream(input, text)).resolves.toBe("portable bytes");
    expect(undiciRequest).toHaveBeenCalledWith(
      `http://openmapx-ops-agent:8080/v1/backup-streams/${input.streamId}`,
      expect.objectContaining({
        method: "GET",
        headers: {
          authorization: "Bearer api-token",
          "x-openmapx-backup-capability": input.capability,
        },
      }),
    );
  });

  it("passes the caller's signal to the request", async () => {
    respond(200, Buffer.from("x"));
    const controller = new AbortController();
    await withBackupStream({ ...input, signal: controller.signal }, async () => {});
    expect(undiciRequest.mock.calls[0]?.[1]).toMatchObject({ signal: controller.signal });
  });

  it("refuses a stream that is gone, and closes its body", async () => {
    const body = respond(410, Buffer.from('{"error":"gone"}'), "application/json");
    const use = vi.fn();
    const failure = await withBackupStream(input, use).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BackupStreamTransportError);
    expect((failure as BackupStreamTransportError).status).toBe(410);
    expect(use).not.toHaveBeenCalled();
    expect(body.destroyed).toBe(true);
  });

  it("closes the body once the consumer is done, even if it read nothing", async () => {
    const body = respond(200, Buffer.from("unread"));
    await withBackupStream(input, async () => "done");
    expect(body.destroyed).toBe(true);
  });

  it("sends nothing for a stream id that is not one", async () => {
    await expect(
      withBackupStream({ ...input, streamId: "../operations" }, async () => {}),
    ).rejects.toThrow();
    expect(undiciRequest).not.toHaveBeenCalled();
  });
});
