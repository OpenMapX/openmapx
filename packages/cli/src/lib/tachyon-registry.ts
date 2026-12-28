import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { cliAcquisitionOptions } from "./execution-deadline";

export const codePattern = /^(?:[a-z]{2}|world)$/;
const repo = "marselnenaj/tachyon/shards";
const registry = `https://ghcr.io/v2/${repo}`;
const digest = z.string().regex(/^[a-f0-9]{64}$/);

function deadline(ms: number, cancel?: AbortSignal) {
  const signals = [AbortSignal.timeout(ms), cliAcquisitionOptions().signal, cancel];
  return AbortSignal.any(signals.filter((signal) => signal !== undefined));
}

class TachyonRegistryError extends Error {
  constructor(readonly status: number) {
    super(`Tachyon registry request failed (HTTP ${status})`);
  }
}

async function* bounded(response: Response, max: number) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new TachyonRegistryError(response.status);
  }
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw Error("Oversized Tachyon response");
    yield chunk;
  }
}

async function json(response: Response) {
  const chunks = [];
  for await (const chunk of bounded(response, 1024 * 1024)) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
}

// Use a fresh anonymous pull token even for long sequences of downloads.
// Never forward it to a signed storage URL or use the operator's Docker credentials.
async function request(path: string, signal: AbortSignal) {
  const auth = await fetch(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`, {
    redirect: "error",
    signal,
  });
  const { token } = z.object({ token: z.string().min(1) }).parse(await json(auth));
  const response = await fetch(`${registry}/${path}`, {
    redirect: "manual",
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.oci.image.manifest.v1+json",
    },
  });
  if (response.status < 300 || response.status >= 400) return response;
  await response.body?.cancel();
  const target = new URL(response.headers.get("location") ?? "");
  if (target.origin !== "https://pkg-containers.githubusercontent.com")
    throw Error("Unexpected Tachyon storage host");
  return fetch(target, { redirect: "error", signal });
}

async function* blob(hash: string, bytes: number, signal: AbortSignal) {
  const response = await request(`blobs/sha256:${hash}`, signal);
  const sha = createHash("sha256");
  let size = 0;
  for await (const chunk of bounded(response, bytes)) {
    size += chunk.length;
    sha.update(chunk);
    yield chunk;
  }
  if (size !== bytes || sha.digest("hex") !== hash) throw Error("Tachyon size or SHA-256 mismatch");
}

// Resolve all indexes from one catalogue. Fetch the exact blobs it names, never
// a second mutable country tag that may already refer to a different snapshot.
export async function tachyonCatalog(selection: string[] | "planet", cancel?: AbortSignal) {
  const signal = deadline(60_000, cancel);
  const manifest = await json(await request("manifests/v4-index", signal));
  const { layers } = z
    .object({
      layers: z.array(
        z.object({
          digest: z.string(),
          size: z.int().positive(),
          annotations: z.record(z.string(), z.string()),
        }),
      ),
    })
    .parse(manifest);
  const layer = layers.find(
    (l) => l.annotations["org.opencontainers.image.title"] === "shards.json",
  );
  if (!layer || layer.size > 1024 * 1024 || !layer.digest.startsWith("sha256:"))
    throw Error("Invalid Tachyon catalogue layer");
  const chunks = [];
  for await (const chunk of blob(digest.parse(layer.digest.slice(7)), layer.size, signal))
    chunks.push(chunk);
  const { shards } = z
    .object({ format: z.literal("v4"), shards: z.record(z.string(), z.unknown()) })
    .parse(JSON.parse(Buffer.concat(chunks).toString()));
  const codes = selection === "planet" ? Object.keys(shards) : selection;
  if (selection === "planet" && (!codes.includes("world") || codes.length < 2))
    throw Error("Incomplete worldwide Tachyon catalogue");
  return codes.map((code) => {
    // The full catalogue supplies file names, so constrain its keys like CLI input.
    if (!codePattern.test(code)) throw Error("Invalid Tachyon index code");
    if (!shards[code]) throw Error(`No prebuilt Tachyon index for ${code}`);
    const {
      data_date,
      files: [file],
    } = z
      .object({
        data_date: z.iso.date(),
        files: z.tuple([
          z.object({
            name: z.literal(`${code}.idx`),
            bytes: z
              .int()
              .positive()
              .max(4 * 1024 ** 3),
            sha256: digest,
          }),
        ]),
      })
      .parse(shards[code]);
    return { ...file, code, date: data_date };
  });
}

/** A lost connection or an overloaded server, which the same request can survive a moment later. */
function temporary(error: unknown) {
  return error instanceof TachyonRegistryError
    ? error.status === 429 || error.status >= 500
    : error instanceof TypeError;
}

export async function downloadTachyonIndex(
  index: { bytes: number; sha256: string },
  path: string,
  cancel?: AbortSignal,
) {
  for (let attempt = 0; ; attempt++) {
    const signal = deadline(60 * 60_000, cancel);
    const file = await open(path, "wx");
    try {
      await file.writeFile(blob(index.sha256, index.bytes, signal));
      await file.sync();
      return;
    } catch (error) {
      if (signal.aborted || attempt >= 2 || !temporary(error)) throw error;
      await rm(path);
    } finally {
      await file.close();
    }
    await delay(1000 * 2 ** attempt, undefined, { signal });
  }
}
