import { createHash } from "node:crypto";
import type { LoadedIntegration } from "@openmapx/integration-framework";
import type { FastifyPluginAsync } from "fastify";
import { readIntegrationFile } from "../integration-files";
import {
  contentTypeFor,
  describedFileSha256,
  isServablePath,
  OPAQUE_CONTENT_TYPE,
  servedPathHasNoLink,
} from "../integration-web-files";
import { declareRouteAuth } from "../utils/route-auth";

interface IntegrationFilesRouteOptions {
  getIntegrations?: () => LoadedIntegration[];
  readFile?: typeof readIntegrationFile;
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
      const notFound = () => reply.status(404).send({ error: "Not found" });
      if (request.validationError) return notFound();
      const { id, digest, "*": path } = request.params;
      const getIntegrations =
        options.getIntegrations ?? (await import("../integration-host")).getAllIntegrations;
      const integration = getIntegrations().find((candidate) => candidate.id === id);
      const files = integration?.files;
      if (!integration?.enabled || !files || files.digest !== digest) return notFound();
      if (!isServablePath(path)) return notFound();
      // Only what the digest covers is served: a file added or changed after
      // load is not, and nothing is ever served through a symbolic link.
      const sha256 = describedFileSha256(integration.directory, files.digest, path);
      if (!sha256 || !servedPathHasNoLink(integration.directory, path)) return notFound();
      const bytes = readFile(integration.directory, path);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sha256) return notFound();

      const etag = `"${sha256}"`;
      const type = contentTypeFor(path);
      reply
        .header("Cache-Control", IMMUTABLE)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("ETag", etag);
      if (ifNoneMatchHits(request.headers["if-none-match"], etag)) return reply.status(304).send();
      reply.header("Content-Type", type);
      if (type === OPAQUE_CONTENT_TYPE) reply.header("Content-Disposition", "attachment");
      if (type.startsWith("image/svg+xml")) reply.header("Content-Security-Policy", SVG_POLICY);
      return reply.send(bytes);
    },
  );
};
