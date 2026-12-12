import {
  getGlobalDispatcher,
  setGlobalDispatcher,
  FormData as UndiciFormData,
  Headers as UndiciHeaders,
  Request as UndiciRequest,
  Response as UndiciResponse,
  fetch as undiciFetch,
} from "undici";

import { connectionSignal, createPinnedDispatcher } from "./http/pinned-fetch";
import { resolvePublicConnectionAddresses } from "./http/safe-download";
import { publicOverpassHost } from "./places/overpass/fallback";
import {
  assertOverpassRedirectAllowed,
  assertPublicOverpassAllowed,
} from "./utils/osm-query-state";

// Raw server fetch (including automatic redirects) and Undici request share
// this dispatcher. Only the two public origins need the guarded address loop.
const publicDispatcher = createPinnedDispatcher([], resolvePublicConnectionAddresses);
setGlobalDispatcher(
  getGlobalDispatcher().compose((dispatch) => (options, handler) => {
    const origin = String(options.origin);
    if (!publicOverpassHost(origin)) return dispatch(options, handler);
    assertPublicOverpassAllowed(origin);
    // undici.request includes its signal here. Fetch supplies it at entry below.
    const signal =
      "signal" in options && options.signal instanceof AbortSignal
        ? options.signal
        : connectionSignal.getStore();
    return connectionSignal.run(signal, () => publicDispatcher.dispatch(options, handler));
  }),
);

// Undici keeps one dispatcher across all hops of a fetch. Observe the
// redirect status here and check the actual next origin before dispatch,
// leaving Location parsing, method changes and body handling to Fetch.
function guardedFetchDispatcher() {
  let redirectFrom: string | undefined;
  return getGlobalDispatcher().compose((dispatch) => (options, handler) => {
    const origin = String(options.origin);
    if (redirectFrom) assertOverpassRedirectAllowed(redirectFrom, origin);
    const onResponseStart = handler.onResponseStart;
    handler.onResponseStart = function (controller, status, headers, message) {
      if ([301, 302, 303, 307, 308].includes(status)) redirectFrom = origin;
      onResponseStart?.call(this, controller, status, headers, message);
    };
    return dispatch(options, handler);
  });
}

// Node 24's bundled Undici can terminate the process when an upstream closes a
// socket while its HTTP/1 parser is paused. Keep fetch and the related classes
// on the fixed standalone implementation because Requests from the bundled and
// standalone implementations are not interchangeable.
const standaloneFetch = undiciFetch as unknown as typeof globalThis.fetch;
globalThis.fetch = (input, init) => {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
  const options = redirect === "follow" ? { ...init, dispatcher: guardedFetchDispatcher() } : init;
  return connectionSignal.run(signal, () => standaloneFetch(input, options));
};
globalThis.FormData = UndiciFormData as unknown as typeof globalThis.FormData;
globalThis.Headers = UndiciHeaders as unknown as typeof globalThis.Headers;
globalThis.Request = UndiciRequest as unknown as typeof globalThis.Request;
globalThis.Response = UndiciResponse as unknown as typeof globalThis.Response;
