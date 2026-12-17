import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isComponentId } from "@openmapx/core/component-id";
import { services } from "@openmapx/core/server";

type ExecFile = (
  file: string,
  args: readonly string[],
  options: { signal: AbortSignal; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

type Removal = {
  extensionId: string;
  keep?: readonly string[];
  checkOnly?: boolean;
  verify?: (key: string, identity: string) => void;
};

export interface ExtensionResourcesOptions {
  infraDir?: string;
  execFile: ExecFile;
  loadAuthority(): Promise<{ services: readonly services.LoadedService[] }>;
}

const DOCKER_TIMEOUT_MS = 30_000;
const DOCKER_REMOVE_TIMEOUT_MS = 2 * 60_000;
const MAX_LISTED = 256;
/** A name Docker gives a volume or network. */
const DOCKER_OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
/** The name a Compose file gives a volume, which Compose records on it. */
const COMPOSE_VOLUME_LABEL = "com.docker.compose.volume";
const ANONYMOUS = "com.docker.volume.anonymous";

function mountDirectory(infraDir: string, extensionId: string): string {
  if (!isComponentId(extensionId)) throw new Error("Invalid extension owner");
  return join(services.agentStatePaths(infraDir).directory, "anonymous-volumes", extensionId);
}

function anonymous(labels: string): boolean {
  const parsed = JSON.parse(labels);
  return parsed?.[ANONYMOUS] === "" && Object.keys(parsed).length === 1;
}

/** Before removing a verified container, retain Docker's anonymous mount identities for purge. */
export async function rememberExtensionMounts(
  infraDir: string,
  extensionId: string,
  containerId: string,
  run: (args: string[]) => Promise<{ stdout: string }>,
): Promise<string[]> {
  const directory = mountDirectory(infraDir, extensionId);
  const mounts = JSON.parse(
    (await run(["container", "inspect", "--format", "{{json .Mounts}}", containerId])).stdout,
  );
  if (!Array.isArray(mounts) || mounts.length > MAX_LISTED)
    throw new Error("Docker returned unexpected mounts");
  const retained = new Set<string>();
  for (const mount of mounts) {
    if (mount.Type !== "volume") continue;
    const name = mount.Name;
    if (typeof name !== "string" || !DOCKER_OBJECT_NAME.test(name))
      throw new Error("Docker returned an invalid volume");
    retained.add(name);
    const labels = await run(["volume", "inspect", "--format", "{{json .Labels}}", name]);
    if (!anonymous(labels.stdout)) continue;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, name), "", { mode: 0o600, flush: true });
  }
  return [...retained].sort();
}

function lines(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Whether Docker's own labels on an object name exactly this extension in the
 * stack's project. The listing already filters by both; this is read again
 * from the object itself before anything is removed.
 */
function ownedLabels(json: string, extensionId: string): Record<string, unknown> | null {
  let labels: unknown;
  try {
    labels = JSON.parse(json);
  } catch {
    return null;
  }
  if (!labels || typeof labels !== "object") return null;
  const record = labels as Record<string, unknown>;
  return record[services.EXTENSION_LABEL] === extensionId &&
    record[COMPOSE_PROJECT_LABEL] === services.STACK_PROJECT
    ? record
    : null;
}

export function createExtensionResources(options: ExtensionResourcesOptions) {
  const docker = async (args: string[], signal: AbortSignal, timeout = DOCKER_TIMEOUT_MS) =>
    (await options.execFile("docker", args, { signal, timeout, maxBuffer: 1024 * 1024 })).stdout;
  const labelled = async (
    group: "volume" | "network",
    extensionId: string,
    signal: AbortSignal,
  ) => {
    const names = lines(
      await docker(
        [
          group,
          "ls",
          "--format",
          "{{.Name}}",
          "--filter",
          `label=${services.EXTENSION_LABEL}=${extensionId}`,
          "--filter",
          `label=${COMPOSE_PROJECT_LABEL}=${services.STACK_PROJECT}`,
        ],
        signal,
      ),
    );
    if (names.length > MAX_LISTED || names.some((name) => !DOCKER_OBJECT_NAME.test(name)))
      throw new Error("Docker listed unexpected objects");
    return [...new Set(names)].sort();
  };

  /** The listed volumes whose own labels name the extension in the stack's project. */
  const ownedVolumes = async (extensionId: string, signal: AbortSignal) => {
    const owned = new Map<string, unknown>();
    for (const name of await labelled("volume", extensionId, signal)) {
      const labels = await docker(
        ["volume", "inspect", "--format", "{{json .Labels}}", name],
        signal,
      );
      const record = ownedLabels(labels, extensionId);
      if (record) owned.set(name, record[COMPOSE_VOLUME_LABEL]);
    }
    return owned;
  };

  /**
   * The declared volumes that exist in the stack's project with another
   * extension's label: Compose would attach the service to that data. Found by
   * Compose's own label for the name the manifest gives the volume.
   */
  const foreignVolumes = async (
    extensionId: string,
    declared: readonly string[],
    signal: AbortSignal,
  ) => {
    const foreign: Array<{ volume: string; extensionId: string | null }> = [];
    for (const volume of [...new Set(declared)].sort()) {
      const names = lines(
        await docker(
          [
            "volume",
            "ls",
            "--format",
            "{{.Name}}",
            "--filter",
            `label=${COMPOSE_PROJECT_LABEL}=${services.STACK_PROJECT}`,
            "--filter",
            `label=${COMPOSE_VOLUME_LABEL}=${volume}`,
          ],
          signal,
        ),
      );
      if (names.length > MAX_LISTED || names.some((name) => !DOCKER_OBJECT_NAME.test(name)))
        throw new Error("Docker listed unexpected objects");
      for (const name of [...new Set(names)]) {
        let labels: unknown;
        try {
          labels = JSON.parse(
            (
              await docker(["volume", "inspect", "--format", "{{json .Labels}}", name], signal)
            ).trim(),
          );
        } catch {
          continue;
        }
        const record =
          labels && typeof labels === "object" ? (labels as Record<string, unknown>) : {};
        if (record[COMPOSE_VOLUME_LABEL] !== volume) continue;
        const owner = record[services.EXTENSION_LABEL];
        // A volume without the label is one an extension's service made
        // before volumes carried it; only a named other owner is refused.
        if (owner === undefined || owner === extensionId) continue;
        foreign.push({
          volume,
          extensionId: typeof owner === "string" && isComponentId(owner) ? owner : null,
        });
        break;
      }
    }
    return foreign;
  };

  const inspectVolumes = async (
    operation: { extensionId: string; volumes?: readonly string[] },
    signal: AbortSignal,
  ) => ({
    labelled: [...(await ownedVolumes(operation.extensionId, signal)).keys()],
    foreign: await foreignVolumes(operation.extensionId, operation.volumes ?? [], signal),
  });

  const removeVolumes = async (operation: Removal, signal: AbortSignal) => {
    const result = {
      removed: [] as string[],
      inUse: [] as string[],
      platformOwned: [] as string[],
    };
    const authority = await options.loadAuthority();
    const builtInVolumes = authority.services
      .filter((service) => service.isBuiltIn)
      .flatMap((service) => (service.manifest.volumes ?? []).map((volume) => volume.name));
    const keep = new Set(operation.keep ?? []);
    const owned = await ownedVolumes(operation.extensionId, signal);
    const names = new Set(owned.keys());
    // Rollbacks supply a keep list, even when empty. Only a data purge may
    // erase anonymous volumes remembered across disables and kept uninstalls.
    const directory =
      options.infraDir && !operation.keep
        ? mountDirectory(options.infraDir, operation.extensionId)
        : undefined;
    const recorded = directory
      ? await readdir(directory).catch((error) => {
          if (error.code === "ENOENT") return [];
          throw error;
        })
      : [];
    if (directory && recorded.length) {
      const existing = new Set(
        lines(
          await docker(
            ["volume", "ls", "--format", "{{.Name}}", "--filter", `label=${ANONYMOUS}`],
            signal,
          ),
        ),
      );
      for (const name of recorded) {
        if (!DOCKER_OBJECT_NAME.test(name)) throw new Error("Invalid recorded mount");
        if (!existing.has(name)) {
          if (
            (operation.checkOnly || operation.verify) &&
            lines(await docker(["volume", "ls", "--format", "{{.Name}}"], signal)).includes(name)
          )
            throw Error("A recorded mount was replaced");
          if (!operation.checkOnly) await rm(join(directory, name), { force: true });
          continue;
        }
        let labels: string;
        try {
          labels = await docker(
            ["volume", "inspect", "--format", "{{json .Labels}}", name],
            signal,
          );
        } catch (error) {
          // The contained runner strips stderr. Confirm absence before forgetting ownership.
          signal.throwIfAborted();
          const listed = await docker(
            ["volume", "ls", "--format", "{{.Name}}", "--filter", `name=${name}`],
            signal,
          );
          if (lines(listed).includes(name)) throw error;
          if (!operation.checkOnly) await rm(join(directory, name), { force: true });
          continue;
        }
        if (anonymous(labels)) names.add(name);
        else if (operation.checkOnly || operation.verify)
          throw Error("A recorded mount was replaced");
      }
    }
    for (const name of names) {
      if (keep.has(name)) continue;
      // A label is only a claim; a built-in's volume is never an extension's.
      if (
        builtInVolumes.some(
          (volume) => name === `${services.STACK_PROJECT}_${volume}` || owned.get(name) === volume,
        )
      ) {
        if (operation.verify) throw Error("A volume belongs to the platform");
        result.platformOwned.push(name);
        continue;
      }
      const users = lines(await docker(["ps", "-a", "--filter", `volume=${name}`, "-q"], signal));
      if (users.length > 0) {
        if (operation.verify) throw Error("An extension volume is still attached");
        result.inUse.push(name);
        continue;
      }
      if (operation.verify) {
        const identity = (
          await docker(
            ["volume", "inspect", "--format", "{{.CreatedAt}} {{json .Labels}}", name],
            signal,
          )
        ).trim();
        if (!identity) throw Error("Unidentified extension volume");
        operation.verify("volume:" + name, services.sha256Hex(Buffer.from(identity)));
      }
      if (operation.checkOnly) continue;
      await docker(["volume", "rm", name], signal, DOCKER_REMOVE_TIMEOUT_MS);
      if (directory && recorded.includes(name)) await rm(join(directory, name), { force: true });
      result.removed.push(name);
    }
    return result;
  };

  const removeNetworks = async (operation: Removal, signal: AbortSignal) => {
    const result = { removed: [] as string[], inUse: [] as string[] };
    for (const name of await labelled("network", operation.extensionId, signal)) {
      if (operation.keep?.includes(name)) continue;
      const [labels = "", containers = ""] = (
        await docker(
          ["network", "inspect", "--format", "{{json .Labels}} {{len .Containers}}", name],
          signal,
        )
      )
        .trim()
        .split(/ (?=\d+$)/);
      if (!ownedLabels(labels, operation.extensionId) || !/^\d+$/.test(containers)) {
        if (operation.checkOnly || operation.verify)
          throw Error("An extension network was replaced");
        continue;
      }
      if (Number(containers) > 0) {
        if (operation.verify) throw Error("An extension network is still attached");
        result.inUse.push(name);
        continue;
      }
      if (operation.verify) {
        const identity = (
          await docker(["network", "inspect", "--format", "{{.Id}}", name], signal)
        ).trim();
        if (!identity) throw Error("Unidentified extension network");
        operation.verify("network:" + name, services.sha256Hex(Buffer.from(identity)));
      }
      if (operation.checkOnly) continue;
      await docker(["network", "rm", name], signal, DOCKER_REMOVE_TIMEOUT_MS);
      result.removed.push(name);
    }
    return result;
  };

  return { inspectVolumes, removeVolumes, removeNetworks, labelled };
}

const HOST_PATH = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
/** On every host-directory probe container. */
const PROBE_LABEL = "org.openmapx.probe=host-path";

/**
 * Whether a directory exists on the host, as Docker sees it. The agent's own
 * file system does not show the host's, so it asks Docker to create, without
 * starting, a container that binds the directory the way Compose's long
 * syntax does, which refuses a source that does not exist. A failed create
 * says nothing on its own, so the same create with `control`, a directory the
 * host has (the checkout's infra directory), must succeed first.
 *
 * Every probe container carries `PROBE_LABEL` and is removed on every way out,
 * with its own deadline rather than the operation's signal, which may already
 * be aborted. A create that failed, timed out or was aborted may still have
 * created one. Scope cleanup to this create, even during concurrent reviews.
 */
export function dockerHostPathProbe(
  execFile: ExtensionResourcesOptions["execFile"],
  control: string,
  container = services.serviceContainerName("ops-agent"),
): (source: string, signal: AbortSignal) => Promise<boolean> {
  const docker = async (args: string[], signal: AbortSignal) =>
    (await execFile("docker", args, { signal, timeout: DOCKER_TIMEOUT_MS, maxBuffer: 64 * 1024 }))
      .stdout;
  const cleanupSignal = () => AbortSignal.timeout(DOCKER_TIMEOUT_MS);
  const removeLabelled = async (label: string) => {
    const ids = (
      await docker(
        ["container", "ls", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`],
        cleanupSignal(),
      )
    )
      .split("\n")
      .map((id) => id.trim());
    for (const id of ids.filter((candidate) => CONTAINER_ID.test(candidate)))
      await docker(["container", "rm", "-f", id], cleanupSignal()).catch(() => {});
  };
  /** Whether Docker created the container; throws when its answer says neither. */
  const creates = async (source: string, image: string, signal: AbortSignal) => {
    const label = `org.openmapx.probe-id=${randomUUID()}`;
    let id: string;
    try {
      id = (
        await docker(
          [
            "container",
            "create",
            services.NO_PULL_FLAG,
            "--label",
            PROBE_LABEL,
            "--label",
            label,
            "--network",
            "none",
            "--mount",
            `type=bind,source=${source},target=/openmapx-probe,readonly`,
            "--entrypoint",
            "true",
            image,
          ],
          signal,
        )
      ).trim();
    } catch (error) {
      await removeLabelled(label).catch(() => {});
      if (signal.aborted) throw error;
      return false;
    }
    if (!CONTAINER_ID.test(id)) {
      await removeLabelled(label).catch(() => {});
      throw new Error("Docker cannot check host directories");
    }
    await docker(["container", "rm", "-f", id], cleanupSignal()).catch(() =>
      removeLabelled(label).catch(() => {}),
    );
    return true;
  };
  return async (source, signal) => {
    if (!HOST_PATH.test(source)) return false;
    const image = (
      await docker(["container", "inspect", "--format", "{{.Image}}", container], signal)
    ).trim();
    if (!IMAGE_ID.test(image) || !(await creates(control, image, signal)))
      throw new Error("Docker cannot check host directories");
    return creates(source, image, signal);
  };
}
