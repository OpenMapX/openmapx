import {
  createSecretBackedRedisClient,
  type RedisSecretOptions,
} from "@openmapx/core/redis-secret";
import Redis from "ioredis";

export async function createRedisClient(options: RedisSecretOptions): Promise<Redis> {
  return createSecretBackedRedisClient(
    options,
    { enableOfflineQueue: false },
    (url, clientOptions) => new Redis(url, clientOptions),
  );
}

const OPEN_DEADLINE_MS = 5_000;

/**
 * Connects a client before its first command. The clients are lazy and queue
 * nothing, so a command that has to open the connection itself is refused
 * although the store is up. A store that does not answer in time is reported,
 * not thrown: ioredis keeps reconnecting in the background.
 */
export async function openRedisClient(
  client: Pick<Redis, "connect"> & { status: string },
  onUnavailable: (error: unknown) => void,
): Promise<void> {
  if (client.status !== "wait") return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`No connection within ${OPEN_DEADLINE_MS} ms`)),
          OPEN_DEADLINE_MS,
        );
      }),
    ]);
  } catch (error) {
    onUnavailable(error);
  } finally {
    clearTimeout(timeout);
  }
}

const url = process.env.REDIS_URL?.trim();
const passwordFile = process.env.REDIS_PASSWORD_FILE?.trim();

if (url && !passwordFile) {
  throw new Error("REDIS_PASSWORD_FILE is required when REDIS_URL is configured");
}

export const redis = url && passwordFile ? await createRedisClient({ url, passwordFile }) : null;
