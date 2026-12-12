import { scrubUrl } from "../scrub-secrets";

// Kept apart from safe-download so code that only classifies the error does not
// load the pinned fetch transport and its HTTP client.

/** A host HTTP destination was refused before opening a socket. No URL or credentials are retained. */
export class HttpDestinationError extends Error {
  readonly code = "HTTP_DESTINATION_REFUSED";

  constructor(readonly reason: "policy" | "resolution" = "policy") {
    super("HTTP destination refused (private, non-public, invalid or unresolvable address)");
    this.name = "HttpDestinationError";
  }
}

export class PublicOverpassDisabledError extends HttpDestinationError {
  constructor() {
    super();
    this.message = "Public Overpass is disabled";
  }
}

/** A redirect to or from a public Overpass host, refused whatever the switch says. */
export class PublicOverpassRedirectError extends HttpDestinationError {
  constructor() {
    super();
    this.message = "Public Overpass redirect refused";
  }
}

/** Safe metadata for non-success HTTP responses; deliberately excludes their body and request headers. */
export class SafeFetchHttpError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly finalUrl: string;

  constructor(status: number, finalUrl: string, retryAfterSeconds: number | null) {
    super(`Request failed: HTTP ${status} from ${URL.parse(finalUrl)?.hostname || "unknown host"}`);
    this.name = "SafeFetchHttpError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.finalUrl = scrubUrl(finalUrl);
  }
}
