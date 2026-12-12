import {
  getGlobalDispatcher,
  setGlobalDispatcher,
  FormData as UndiciFormData,
  Headers as UndiciHeaders,
  Request as UndiciRequest,
  Response as UndiciResponse,
  fetch as undiciFetch,
} from "undici";

import { createPinnedDispatcher } from "./http/pinned-fetch";
import { resolvePublicConnectionAddresses } from "./http/safe-download";
import { publicOverpassHost } from "./places/overpass/fallback";
import { assertPublicOverpassAllowed } from "./utils/osm-query-state";

// Raw server fetch (including automatic redirects) and Undici request share
// this dispatcher. Only the two public origins need the guarded address loop.
const publicDispatcher = createPinnedDispatcher([], resolvePublicConnectionAddresses);
setGlobalDispatcher(
  getGlobalDispatcher().compose((dispatch) => (options, handler) => {
    const origin = String(options.origin);
    if (!publicOverpassHost(origin)) return dispatch(options, handler);
    assertPublicOverpassAllowed(origin);
    return publicDispatcher.dispatch(options, handler);
  }),
);

// Node 24's bundled Undici can terminate the process when an upstream closes a
// socket while its HTTP/1 parser is paused. Keep fetch and the related classes
// on the fixed standalone implementation because Requests from the bundled and
// standalone implementations are not interchangeable.
globalThis.fetch = undiciFetch as unknown as typeof globalThis.fetch;
globalThis.FormData = UndiciFormData as unknown as typeof globalThis.FormData;
globalThis.Headers = UndiciHeaders as unknown as typeof globalThis.Headers;
globalThis.Request = UndiciRequest as unknown as typeof globalThis.Request;
globalThis.Response = UndiciResponse as unknown as typeof globalThis.Response;
