import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { services } from "@openmapx/core/server";
import type { DockerRuntimeOptions } from "./docker-runtime";
import type { TrustedConfigurationAuthoritySnapshot } from "./trusted-config-runtime";

export interface OwnedServiceSnapshot {
  serviceId: string;
  containerId: string;
  state: "running" | "stopped" | "created" | "restarting" | "paused" | "unknown";
  /** Docker's health of the container; `none` without a health check, unset for a value outside these. */
  health?: "healthy" | "unhealthy" | "starting" | "none";
  /** When the container last started, as an ISO time; unset when it never started. */
  startedAt?: string;
  /** How often Docker restarted the container under its restart policy. */
  restartCount?: number;
  /** The container's `com.docker.compose.config-hash` label; null without a readable one. */
  configHash: string | null;
  provenance: {
    project: string;
    composeWorkingDirectory: string;
    composeConfigFiles: string[];
    imageId: string;
  };
}
/** Docker-host metadata provenance; it does not authenticate a hostile Docker administrator. */
interface OwnedServiceInventory {
  services: OwnedServiceSnapshot[];
  /** Retention-only observations, never authorization claims. */
  observedContainerIds: string[];
  /** Registered candidates whose provenance could not be verified; denial only. */
  unverifiedServiceIds: string[];
}
export interface OwnedServiceResolver {
  inspectOwnedServices(signal: AbortSignal): Promise<OwnedServiceSnapshot[]>;
  inspectInventory?(signal: AbortSignal): Promise<OwnedServiceInventory>;
}
/**
 * The generation whose compose file created the container, as its verified
 * provenance names it; null when it names no single generation compose file.
 */
export function ownedServiceRevisionId(snapshot: OwnedServiceSnapshot): string | null {
  const [file, ...others] = snapshot.provenance.composeConfigFiles;
  if (!file || others.length > 0 || basename(file) !== services.GENERATED_COMPOSE_FILE) return null;
  const revisionId = basename(dirname(file));
  return /^cfg1_[A-Za-z0-9_-]{43}$/.test(revisionId) ? revisionId : null;
}
const FAILED = "Owned service inventory unavailable";
const ID = /^[a-f0-9]{64}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const CONFIG_HASH = /^[a-f0-9]{64}$/;
// `.Id` exists only in the container's raw JSON, so Docker runs this template
// there, where a missing key fails the whole inspect. `State.Health` is absent
// for a container without a health check: `index` reads it without failing.
const FORMAT =
  '{"Id":{{json .Id}},"Image":{{json .Image}},"State":{{json .State.Status}},"Health":{{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}},"StartedAt":{{json .State.StartedAt}},"RestartCount":{{json .RestartCount}},"ConfigImage":{{json .Config.Image}},"Labels":{{json .Config.Labels}}}';
const HEALTH = ["healthy", "unhealthy", "starting", "none"] as const;

/**
 * Docker's start time as an ISO time. A container that never started carries
 * Go's zero time; that and anything unreadable are left out.
 */
function startedAt(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time <= 0) return undefined;
  return new Date(time).toISOString();
}

function restartCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

/**
 * The stack's containers the agent can tell it created: each from a retained
 * generation's own compose file, with the image that generation names. A
 * container runs the image its generation recorded at commit (or, when that
 * generation recorded none, the image the applied generation recorded for the
 * service), or the one its reference names now; an image pulled since does not
 * make it a stranger.
 */
export function createOwnedServiceResolver(options: {
  stack: services.StackPaths;
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
  loadAuthority(): Promise<TrustedConfigurationAuthoritySnapshot>;
}): OwnedServiceResolver {
  const inspectInventory = async (signal: AbortSignal): Promise<OwnedServiceInventory> => {
    signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const run = async (args: string[]) => {
      signal.throwIfAborted();
      const result = await options.execFile("docker", args, {
        signal,
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        ...(args[0] === "compose" ? { env: services.composeEnvironment() } : {}),
      });
      signal.throwIfAborted();
      if (Buffer.byteLength(result.stdout) > 1024 * 1024) throw new Error(FAILED);
      return result.stdout;
    };
    try {
      const authority = await options.loadAuthority();
      if (
        authority.services.length > 256 ||
        new Set(authority.services.map((s) => s.manifest.id)).size !== authority.services.length
      )
        throw new Error(FAILED);
      const registry = new Map(authority.services.map((s) => [s.manifest.id, s]));
      // A retired service has no manifest; its container is matched by the
      // compose file of the generation that created it, like a deselected one.
      const retired = new Set((authority.retiredServices ?? []).map((s) => s.serviceId));
      if (retired.size > 256) throw new Error(FAILED);
      const listing = (
        await run([
          "container",
          "ls",
          "--all",
          "--no-trunc",
          "--filter",
          `label=com.docker.compose.project=${services.STACK_PROJECT}`,
          "--format",
          "{{.ID}}",
        ])
      ).trim();
      const listed = listing ? listing.split(/\r?\n/) : [];
      if (
        listed.length > 256 ||
        listed.some((id) => !ID.test(id)) ||
        new Set(listed).size !== listed.length
      )
        throw new Error(FAILED);
      // A container removed since the listing (a recreated service's old
      // container, a finished one-off) is left out instead of failing the read.
      const inspected = await services.inspectListedContainers(
        listed,
        (present) => run(["container", "inspect", "--format", FORMAT, ...present]),
        async (id) =>
          (
            await run(["container", "ls", "--all", "--no-trunc", "--quiet", "--filter", `id=${id}`])
          ).trim() !== "",
      );
      const ids = inspected.ids;
      if (!ids.length) return { services: [], observedContainerIds: [], unverifiedServiceIds: [] };
      const rows = inspected.output.trim().split(/\r?\n/);
      if (rows.length !== ids.length) throw new Error(FAILED);
      const infra = realpathSync(options.stack.infraDir);
      const configuredInfra = resolve(options.stack.infraDir);
      const canonical = (path: string): string => {
        if (![infra, configuredInfra].some((root) => path === root || path.startsWith(`${root}/`)))
          throw new Error(FAILED);
        if (!path.startsWith("/") || path !== resolve(path) || /[\0\r\n]/.test(path))
          throw new Error(FAILED);
        return realpathSync(path);
      };
      const found: OwnedServiceSnapshot[] = [];
      const candidates = new Set<string>();
      const images = new Map<string, string>();
      const configurations = new Map<string, Record<string, { image?: string }>>();
      const recorded = new Map<string, Readonly<Record<string, string>>>();
      for (let index = 0; index < rows.length; index++) {
        const row = JSON.parse(rows[index] ?? "") as Record<string, unknown>;
        if (
          row.Id !== ids[index] ||
          typeof row.Image !== "string" ||
          !IMAGE.test(row.Image) ||
          typeof row.State !== "string" ||
          typeof row.ConfigImage !== "string" ||
          !row.Labels ||
          typeof row.Labels !== "object" ||
          Array.isArray(row.Labels)
        )
          throw new Error(FAILED);
        const labels = row.Labels as Record<string, unknown>;
        const serviceId = labels["com.docker.compose.service"];
        // A `compose run` container carries its service's labels but is not
        // that service's container.
        if (labels["com.docker.compose.oneoff"] === "True") continue;
        if (
          labels["com.docker.compose.project"] !== services.STACK_PROJECT ||
          typeof serviceId !== "string" ||
          !(registry.has(serviceId) || retired.has(serviceId))
        )
          continue;
        candidates.add(serviceId);
        const working = labels["com.docker.compose.project.working_dir"];
        const files = labels["com.docker.compose.project.config_files"];
        if (typeof working !== "string" || typeof files !== "string" || files.length > 8192)
          continue;
        let configFiles: string[], workingDirectory: string;
        try {
          configFiles = files.split(",").map(canonical);
          workingDirectory = canonical(working);
        } catch {
          continue;
        }
        const first = configFiles[0];
        const generation = first?.slice(`${infra}/${services.CONFIGURATION_GENERATIONS}/`.length);
        const generationFile =
          first?.startsWith(`${infra}/${services.CONFIGURATION_GENERATIONS}/`) &&
          /^cfg1_[A-Za-z0-9_-]{43}\/docker-compose.generated.yml$/.test(generation ?? "");
        // Stack commands give Compose the generation's own path. A file recorded
        // through a link, such as the movable current pointer, does not say
        // which generation created the container.
        if (
          !first ||
          !generationFile ||
          first !== files.split(",")[0] ||
          workingDirectory !== dirname(first) ||
          configFiles.length !== 1
        )
          continue;
        const revisionId = dirname(first).split("/").at(-1) ?? "";
        try {
          services.configurationGenerationComposeFile(infra, revisionId);
          for (const file of configFiles) {
            const stat = lstatSync(file);
            if (
              !stat.isFile() ||
              stat.isSymbolicLink() ||
              stat.uid !== (process.geteuid?.() ?? 0) ||
              (stat.mode & 0o022) !== 0 ||
              stat.nlink !== 1
            )
              throw new Error(FAILED);
          }
        } catch {
          continue;
        }
        const key = JSON.stringify(configFiles);
        let configuration = configurations.get(key);
        if (!configuration) {
          const args = services.stackComposeArgs({ infraDir: infra, composePath: first });
          if (!args.includes("--project-name"))
            args.splice(1, 0, "--project-name", services.STACK_PROJECT);
          const config = JSON.parse(await run([...args, "config", "--format", "json"])) as {
            services?: Record<string, { image?: string }>;
          };
          if (
            !config.services ||
            typeof config.services !== "object" ||
            Array.isArray(config.services) ||
            Object.keys(config.services).length > 256 ||
            Object.values(config.services).some(
              (entry) =>
                !entry ||
                typeof entry !== "object" ||
                Array.isArray(entry) ||
                (entry.image !== undefined && typeof entry.image !== "string"),
            )
          )
            throw new Error(FAILED);
          configuration = config.services;
          configurations.set(key, configuration);
        }
        // Deselection removes Compose membership, but the registered manifest
        // remains authority for its effective image. A release pin in the
        // generation wins when it names an image for that service.
        const registered = registry.get(serviceId);
        const reference =
          configuration[serviceId]?.image ??
          (registered
            ? services.serviceContainerImageReference(registered.manifest.container)
            : undefined);
        if (
          !reference ||
          row.ConfigImage !== reference ||
          reference.length > 512 ||
          /[\0\r\n]/.test(reference)
        )
          continue;
        const recordedImage = (id: string) => {
          let images = recorded.get(id);
          if (!images) {
            images = services.readGenerationImageIds(infra, id);
            recorded.set(id, images);
          }
          return images[serviceId];
        };
        // Its own generation's record; for a generation written before its
        // images existed, the applied generation's record of the same service.
        const own = recordedImage(revisionId),
          applied = own ? undefined : services.currentConfigurationGeneration(infra);
        if (row.Image !== own && (!applied || row.Image !== recordedImage(applied))) {
          let current = images.get(reference);
          if (!current) {
            current = (await run(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
            if (!IMAGE.test(current)) throw new Error(FAILED);
            images.set(reference, current);
          }
          if (row.Image !== current) continue;
        }
        if (found.some((entry) => entry.serviceId === serviceId)) throw new Error(FAILED);
        const health = HEALTH.find((value) => value === row.Health);
        const started = startedAt(row.StartedAt);
        const restarts = restartCount(row.RestartCount);
        const configHash = labels["com.docker.compose.config-hash"];
        found.push({
          serviceId,
          containerId: row.Id as string,
          state:
            row.State === "exited" || row.State === "dead"
              ? "stopped"
              : ["running", "stopped", "created", "restarting", "paused"].includes(row.State)
                ? (row.State as OwnedServiceSnapshot["state"])
                : "unknown",
          ...(health ? { health } : {}),
          ...(started ? { startedAt: started } : {}),
          ...(restarts !== undefined ? { restartCount: restarts } : {}),
          configHash:
            typeof configHash === "string" && CONFIG_HASH.test(configHash) ? configHash : null,
          provenance: {
            project: services.STACK_PROJECT,
            composeWorkingDirectory: workingDirectory,
            composeConfigFiles: configFiles,
            imageId: row.Image,
          },
        });
      }
      return {
        services: found,
        observedContainerIds: ids,
        unverifiedServiceIds: [...candidates].filter(
          (id) => !found.some((service) => service.serviceId === id),
        ),
      };
    } catch {
      throw new Error(FAILED);
    }
  };
  return {
    inspectInventory,
    inspectOwnedServices: async (signal) => (await inspectInventory(signal)).services,
  };
}
