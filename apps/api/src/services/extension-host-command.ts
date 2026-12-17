import {
  HOST_EXTENSION_REQUEST_BYTES,
  HOST_EXTENSION_RESPONSE_BYTES,
  type HostExtensionRequest,
  type HostExtensionResponse,
  hostExtensionRequestSchema,
  hostExtensionResponseSchema,
} from "@openmapx/core/api-contracts";
import { assertNoPendingRestoreReplay } from "@openmapx/core/jobs";
import { sql } from "../db";
import { assertCurrentMigrationHead } from "../db/migration-runner";
import { initServiceRegistry } from "./service-registry";

async function readRequest(stream: AsyncIterable<Uint8Array>): Promise<HostExtensionRequest> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > HOST_EXTENSION_REQUEST_BYTES) throw new Error("Request too large");
    chunks.push(chunk);
  }
  const input = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  return hostExtensionRequestSchema.parse(JSON.parse(input));
}

/** The API image handles one local request. It never starts the server,
 * migrates a database, runs jobs or accepts a second command. */
export async function runHostExtensionCommand(
  stream: AsyncIterable<Uint8Array>,
  migrationsFolder: string,
): Promise<HostExtensionResponse> {
  let request: HostExtensionRequest;
  try {
    request = await readRequest(stream);
  } catch {
    return { outcome: "refused", reason: "invalid" };
  }
  try {
    await assertNoPendingRestoreReplay(sql);
    await assertCurrentMigrationHead(sql, migrationsFolder);
    await initServiceRegistry({ strict: true });
  } catch {
    return { outcome: "refused", reason: "unavailable" };
  }
  // Reject malformed replies without exposing a value or implying that a
  // transaction which may already have committed can safely be retried.
  const { admitHostExtension } = await import("./extension-host-admission");
  const response = hostExtensionResponseSchema.safeParse(await admitHostExtension(request));
  if (
    !response.success ||
    Buffer.byteLength(JSON.stringify(response.data)) + 1 > HOST_EXTENSION_RESPONSE_BYTES
  )
    throw new Error("Extension request unconfirmed");
  if (request.action === "reconcile" && response.data.outcome === "queued") {
    const { waitForExtensionReload } = await import("./extension-host-reconcile");
    await waitForExtensionReload(response.data.jobId);
    return { outcome: "reconciled" };
  }
  return response.data;
}
