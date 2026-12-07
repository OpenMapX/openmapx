import { instanceStorageRoots, measureStorage } from "@openmapx/core/storage";
import type { DockerRuntimeOptions } from "./docker-runtime";
import type { OpsRuntime } from "./runtime";

const DRIVER_READ_TIMEOUT_MS = 5_000;
const DRIVER_READ_MAX_BUFFER = 4096;

export function installHostStorageRuntime(
  runtime: OpsRuntime,
  options: {
    infraDir: string;
    execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
    measure?: typeof measureStorage;
  },
): void {
  const measure = options.measure ?? measureStorage;
  let cachedDriver: string | undefined;

  const readDriver = async (signal: AbortSignal): Promise<string | null> => {
    if (cachedDriver !== undefined) return cachedDriver;
    try {
      const { stdout } = await options.execFile("docker", ["info", "--format", "{{.Driver}}"], {
        signal,
        timeout: DRIVER_READ_TIMEOUT_MS,
        maxBuffer: DRIVER_READ_MAX_BUFFER,
      });
      const driver = stdout.trim();
      if (driver) {
        cachedDriver = driver;
        return driver;
      }
      return null;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  };

  runtime["host.storage.inspect"] = async (_operation, context) => {
    context.signal.throwIfAborted();
    const driver = await readDriver(context.signal);
    return measure(instanceStorageRoots(options.infraDir, driver));
  };
}
