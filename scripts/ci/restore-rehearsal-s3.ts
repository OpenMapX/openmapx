/**
 * Multipart uploads against the rehearsal's S3 server, through the API's own
 * HTTP client and the built-in S3 target, which the rehearsal's backups are
 * too small to reach:
 *
 *   pnpm -C scripts exec tsx ci/restore-rehearsal-s3.ts
 *
 * Uploads 150 MiB of seeded pseudo-random bytes in three parts and compares
 * the size the target reports after its HEAD and the SHA-256 of a GET with
 * what was sent; aborts a second upload part way through and requires that no
 * unfinished upload is left; then deletes the object. The target is read from
 * REHEARSAL_S3_ENDPOINT, REHEARSAL_S3_BUCKET, REHEARSAL_S3_PREFIX,
 * REHEARSAL_S3_ACCESS_KEY_ID and REHEARSAL_S3_SECRET_ACCESS_KEY.
 */
import { createCipheriv, createHash, type Hash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { Logger } from "@openmapx/integration-framework";
import {
  createS3BackupTarget,
  type HostLookup,
  isPrivateEndpointHost,
  readS3TargetSettings,
} from "../../integrations/backup-target-s3/provider";
import {
  EMPTY_PAYLOAD_SHA256,
  MULTIPART_THRESHOLD,
  signS3Request,
} from "../../integrations/backup-target-s3/sigv4";

const MIB = 1024 * 1024;
const OBJECT_SIZE = 150 * MIB;
/** The aborted upload stops after its first part and part of the second. */
const ABORT_AFTER_BYTES = MULTIPART_THRESHOLD + 16 * MIB;
const CHUNK_BYTES = MIB;
const OPERATION_TIMEOUT_MS = 30 * 60 * 1000;

const logger: Logger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
  debug: () => {},
};

const systemLookup: HostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * `size` bytes of the AES-256-CTR key stream of `seed`, hashed into `hash` as
 * they are read. `onRead` sees the running total before each chunk is handed
 * on.
 */
function seededStream(
  seed: string,
  size: number,
  hash: Hash,
  onRead: (total: number) => void = () => {},
): ReadableStream<Uint8Array> {
  const key = createHash("sha256").update(seed).digest();
  const cipher = createCipheriv("aes-256-ctr", key, Buffer.alloc(16));
  const zeros = Buffer.alloc(CHUNK_BYTES);
  let produced = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (produced >= size) {
          controller.close();
          return;
        }
        const length = Math.min(CHUNK_BYTES, size - produced);
        const chunk = cipher.update(zeros.subarray(0, length));
        produced += length;
        hash.update(chunk);
        onRead(produced);
        controller.enqueue(new Uint8Array(chunk));
      },
    },
    { highWaterMark: 0 },
  );
}

async function main(): Promise<void> {
  const settings = readS3TargetSettings({
    endpoint: required("REHEARSAL_S3_ENDPOINT"),
    bucket: required("REHEARSAL_S3_BUCKET"),
    prefix: process.env.REHEARSAL_S3_PREFIX ?? "",
    pathStyle: true,
    accessKeyId: required("REHEARSAL_S3_ACCESS_KEY_ID"),
    secretAccessKey: required("REHEARSAL_S3_SECRET_ACCESS_KEY"),
  });
  const privateEndpoint = await isPrivateEndpointHost(settings.endpoint.hostname, systemLookup);
  // Imported as an ES module: the API's modules await their clients at load,
  // which a CommonJS script cannot require.
  const { createHttpClient } = await import("../../apps/api/src/integration-clients");
  // The API admits a configured private endpoint by its host, as here.
  const http = createHttpClient(logger, { allowPrivateHosts: [settings.endpoint.hostname] });
  const target = createS3BackupTarget(
    { ...settings, privateEndpoint },
    { http, lookup: systemLookup },
  );
  const signal = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
  const suffix = randomBytes(6).toString("hex");
  const name = `rehearsal-multipart-${suffix}.bin`;
  const aborted = `rehearsal-aborted-${suffix}.bin`;
  try {
    console.log(`Uploading ${OBJECT_SIZE} bytes to ${name}`);
    const sent = createHash("sha256");
    const stored = await target.put(
      name,
      seededStream(name, OBJECT_SIZE, sent),
      OBJECT_SIZE,
      signal,
    );
    const sentSha256 = sent.digest("hex");
    if (stored.size !== OBJECT_SIZE)
      throw new Error(
        `The target reports ${stored.size} bytes after the upload, not ${OBJECT_SIZE}`,
      );

    const url = new URL(`${settings.endpoint.origin}/${settings.bucket}/${settings.prefix}${name}`);
    const { host: _host, ...headers } = signS3Request({
      method: "GET",
      url,
      headers: {},
      payloadSha256: EMPTY_PAYLOAD_SHA256,
      region: settings.region,
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
      now: new Date(),
    });
    const response = await fetch(url, { headers, signal });
    if (!response.ok || !response.body)
      throw new Error(`Reading ${name} back answered HTTP ${response.status}`);
    const read = createHash("sha256");
    let readBytes = 0;
    for await (const chunk of response.body) {
      read.update(chunk);
      readBytes += chunk.byteLength;
    }
    const readSha256 = read.digest("hex");
    if (readBytes !== OBJECT_SIZE || readSha256 !== sentSha256)
      throw new Error(
        `Read back ${readBytes} bytes with SHA-256 ${readSha256}; sent ${OBJECT_SIZE} with ${sentSha256}`,
      );
    console.log(`Read ${name} back: ${readBytes} bytes, SHA-256 ${readSha256}`);

    console.log(`Aborting an upload to ${aborted} after ${ABORT_AFTER_BYTES} bytes`);
    const stop = new AbortController();
    const upload = target.put(
      aborted,
      seededStream(aborted, OBJECT_SIZE, createHash("sha256"), (total) => {
        if (total >= ABORT_AFTER_BYTES && !stop.signal.aborted)
          stop.abort(new Error("The rehearsal aborts this upload"));
      }),
      OBJECT_SIZE,
      AbortSignal.any([signal, stop.signal]),
    );
    const outcome = await upload.then(
      () => "stored",
      () => "aborted",
    );
    if (outcome !== "aborted") throw new Error(`The aborted upload to ${aborted} was stored`);

    const listed = await target.list("rehearsal-", signal);
    if (listed.uploads.length > 0)
      throw new Error(
        `Unfinished uploads are left: ${listed.uploads.map((upload) => upload.name).join(", ")}`,
      );
    if (listed.objects.some((object) => object.name === aborted))
      throw new Error(`The aborted upload left the object ${aborted}`);
    const object = listed.objects.find((candidate) => candidate.name === name);
    if (object?.size !== OBJECT_SIZE)
      throw new Error(`The listing shows ${name} with ${object?.size ?? "no"} bytes`);

    await target.delete(name, signal);
    const after = await target.list("rehearsal-", signal);
    if (after.objects.some((candidate) => candidate.name === name))
      throw new Error(`${name} is still listed after its deletion`);
    console.log("Multipart upload, read-back, abort and deletion passed");
  } catch (error) {
    // Leave nothing behind for the backups' listing, whatever failed.
    await target.delete(name, AbortSignal.timeout(60_000)).catch(() => {});
    throw error;
  } finally {
    await http.dispose();
  }
}

main().catch((error: unknown) => {
  console.error(`Multipart rehearsal failed: ${(error as Error).message}`);
  process.exit(1);
});
