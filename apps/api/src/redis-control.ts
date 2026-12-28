import { createRedisClient } from "./redis";

const cacheUrl = process.env.REDIS_URL?.trim();
const controlUrl = process.env.REDIS_CONTROL_URL?.trim();
const passwordFile = process.env.REDIS_PASSWORD_FILE?.trim();

if (cacheUrl && !controlUrl) {
  throw new Error("REDIS_CONTROL_URL is required when REDIS_URL is configured");
}

if (cacheUrl && controlUrl) {
  // Changing the logical database on the same server does not isolate eviction.
  const cache = new URL(cacheUrl);
  const control = new URL(controlUrl);
  if (cache.hostname === control.hostname && (cache.port || "6379") === (control.port || "6379")) {
    throw new Error("REDIS_CONTROL_URL must use a separate Valkey instance");
  }
}

export const controlRedis =
  cacheUrl && controlUrl && passwordFile
    ? await createRedisClient({ url: controlUrl, passwordFile })
    : null;
