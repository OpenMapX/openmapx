import { createHash } from "node:crypto";
import type { LoadedIntegration } from "@openmapx/integration-framework";
import type { FastifyPluginAsync } from "fastify";
import { integrationFileCache, type VerifiedFileCache } from "../integration-file-cache";
import { readIntegrationFile } from "../integration-files";
import {
  contentTypeFor,
  describedFile,
  isServablePath,
  OPAQUE_CONTENT_TYPE,
  servedPathHasNoLink,
} from "../integration-web-files";
import {
  compressesFileReply,
  negotiateResponseEncoding,
  varyOnAcceptEncoding,
} from "../utils/response-compression";
import { declareRouteAuth } from "../utils/route-auth";

interface IntegrationFilesRouteOptions {
  getIntegrations?: () => LoadedIntegration[];
  readFile?: typeof readIntegrationFile;
  fileCache?: VerifiedFileCache;
}

interface IntegrationFileParams {
  id: string;
  digest: string;
  "*": string;
}

/**
 * The digest in the path covers every servable file of the integration, so a
 * URL never names other bytes and may be cached for good.
 */
const IMMUTABLE = "public, max-age=31536000, immutable";
/** The same policy the layer preview route sends: an SVG opened on its own runs nothing. */
const SVG_POLICY =
  "default-src 'none'; script-src 'none'; connect-src 'none'; img-src 'none'; style-src 'unsafe-inline'; sandbox";

/**
 * Requests that asked while one compression was being built share its
 * rejection; it is logged once, not once per request.
 */
const loggedCompressionFailures = new WeakSet<object>();

const safeErrorName = (error: unknown) => (error instanceof Error ? error.name : "Unknown");

/** The weak comparison over a list that `If-None-Match` calls for. */
function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === "*" || (tag.startsWith("W/") ? tag.slice(2) : tag) === etag);
}

/**
 * Serves the web bundle, assets and message files of an enabled integration
 * under a content-addressed path. Public, because anonymous visitors load the
 * same map UI; it reveals nothing the public metadata does not already list.
 */
export const integrationFilesRoute: FastifyPluginAsync<IntegrationFilesRouteOptions> = async (
  app,
  options,
) => {
  declareRouteAuth(app, "public");
  const readFile = options.readFile ?? readIntegrationFile;
  const fileCache = options.fileCache ?? integrationFileCache;
  app.get<{ Params: IntegrationFileParams }>(
    "/api/integration-files/:id/:digest/*",
    {
      config: { compressFiles: true },
      // Every refusal, a malformed digest included, is the same 404.
      attachValidation: true,
      schema: {
        operationId: "getIntegrationFile",
        tags: ["runtime-metadata"],
        params: {
          type: "object",
          required: ["id", "digest", "*"],
          properties: {
            id: { type: "string" },
            digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
            "*": { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      // A digest URL that is refused now can be valid again after a rollback.
      const notFound = () =>
        reply.header("Cache-Control", "no-store").status(404).send({ error: "Not found" });
      if (request.validationError) return notFound();
      const { id, digest, "*": requestedPath } = request.params;
      const getIntegrations =
        options.getIntegrations ?? (await import("../integration-host")).getAllIntegrations;
      const integration = getIntegrations().find((candidate) => candidate.id === id);
      const files = integration?.files;
      if (!integration?.enabled || !files || files.digest !== digest) return notFound();
      if (!isServablePath(requestedPath)) return notFound();
      const { directory } = integration;
      // Only what the digest covers is served: a file added or changed after
      // load is not, and nothing is ever read through a symbolic link. The
      // request's path only looks the file up; everything after uses the path
      // the description recorded.
      const described = describedFile(directory, digest, requestedPath);
      if (!described) return notFound();
      const { path, sha256 } = described;
      // The digest commits to every file's hash, so a held file under the
      // same directory, digest and path is these bytes; none is read again.
      let held = fileCache.get(directory, digest, path);
      let uncached: Buffer | undefined;
      if (!held) {
        if (!servedPathHasNoLink(directory, path)) return notFound();
        const read = readFile(directory, path);
        if (!read || createHash("sha256").update(read).digest("hex") !== sha256) return notFound();
        held = fileCache.add(directory, digest, path, read, sha256);
        if (!held) uncached = read;
      }

      const etag = `"${sha256}"`;
      const type = contentTypeFor(path);
      const negotiated = held !== undefined && compressesFileReply(type, held.bytes.length);
      reply
        .header("Cache-Control", IMMUTABLE)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("ETag", etag);
      if (negotiated) varyOnAcceptEncoding(reply);
      if (ifNoneMatchHits(request.headers["if-none-match"], etag)) return reply.status(304).send();
      reply.header("Content-Type", type);
      if (type === OPAQUE_CONTENT_TYPE) reply.header("Content-Disposition", "attachment");
      if (type.startsWith("image/svg+xml")) reply.header("Content-Security-Policy", SVG_POLICY);
      // A file too large to hold is compressed by the plugin, as any reply.
      if (!held) return reply.send(uncached);
      // A held file is sent as it is or in a held form; the plugin passes a
      // reply that carries Content-Encoding and skips one marked like this.
      request.headers["x-no-compression"] = "1";
      const encoding =
        negotiated && request.method !== "HEAD"
          ? negotiateResponseEncoding(request.headers["accept-encoding"])
          : undefined;
      if (!encoding) return reply.send(held.bytes);
      let encoded: Buffer;
      try {
        encoded = await fileCache.encode(held, encoding);
      } catch (error) {
        // The identity bytes are valid for every encoding the client accepts.
        // The cache forgets the failed form, so a later request tries again.
        const shared = typeof error === "object" && error !== null ? error : undefined;
        if (!shared || !loggedCompressionFailures.has(shared)) {
          if (shared) loggedCompressionFailures.add(shared);
          request.log.warn(
            { integrationId: id, path, encoding, errorClass: safeErrorName(error) },
            "integration file compression failed; sending it uncompressed",
          );
        }
        // All forms share one strong ETag, so a cache that kept this body
        // under the immutable header would renew it on every revalidation
        // and serve it uncompressed to compressing clients for a year.
        return reply.header("Cache-Control", "no-store").send(held.bytes);
      }
      return reply.header("Content-Encoding", encoding).send(encoded);
    },
  );
};
