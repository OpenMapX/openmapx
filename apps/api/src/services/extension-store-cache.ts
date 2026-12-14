import type Redis from "ioredis";
import { ExtensionStoreError } from "./extension-store-error";

// A fixed script with its key supplied in KEYS. A presence flag keeps a missing
// key distinct from an empty string. No shared-connection WATCH state. The
// catalogue is published only over the bytes the build observed, so a slow old
// build cannot overwrite a newer one.
export const PUBLISH_EXTENSION_CATALOG = `
local catalog = redis.call('GET', KEYS[1])
if (ARGV[1] == '0' and catalog ~= false) or
   (ARGV[1] == '1' and catalog ~= ARGV[2]) then return 0 end
redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
return 1
`;

export async function readExtensionSnapshot(
  client: Pick<Redis, "status" | "connect" | "get">,
  key: string,
) {
  try {
    // A host command starts with a lazy client and no offline queue. The
    // first GET would start the connection but fail before it was ready.
    if (client.status === "wait") await client.connect();
    return await client.get(key);
  } catch {
    throw new ExtensionStoreError("source_storage_unavailable");
  }
}

export async function publishExtensionCatalog(
  client: Pick<Redis, "eval">,
  catalogKey: string,
  catalogSnapshot: string | null,
  nextCatalog: string,
  ttl: number,
): Promise<void> {
  let result: unknown;
  try {
    result = await client.eval(
      PUBLISH_EXTENSION_CATALOG,
      1,
      catalogKey,
      catalogSnapshot === null ? "0" : "1",
      catalogSnapshot ?? "",
      nextCatalog,
      String(ttl),
    );
  } catch {
    // Includes ambiguous transport failure after execution: no retry or success.
    throw new ExtensionStoreError("source_storage_unavailable");
  }
  if (result === 0) throw new ExtensionStoreError("catalog_conflict");
  if (result !== 1) throw new ExtensionStoreError("source_storage_unavailable");
}
