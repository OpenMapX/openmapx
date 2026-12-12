import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { publicOverpassHost } from "../places/overpass/fallback";
import { PublicOverpassDisabledError } from "./safe-fetch-error";

/** Non-API hosts that retain Node or framework fetch, including automatic redirect hops. */
export function installServerDispatchGuard(): void {
  setGlobalDispatcher(
    getGlobalDispatcher().compose((dispatch) => (options, handler) => {
      if (publicOverpassHost(String(options.origin))) throw new PublicOverpassDisabledError();
      return dispatch(options, handler);
    }),
  );
}
