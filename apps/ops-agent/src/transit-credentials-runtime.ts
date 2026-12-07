/** Fixed read-only catalog/credential inspection. Host paths and values never leave the agent. */
import { createHmac } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { closeControlInstallation, openControlInstallation } from "@openmapx/core/build-artifacts";
import {
  type CatalogPinSet,
  catalogRevisionId,
  pinnedAtlasCommit,
  pinnedTransitousCommit,
  readCatalogPinSet,
  readCatalogProposal,
} from "@openmapx/core/catalog-pins";
import { type OpsResultFor, TRANSIT_CREDENTIALS_ABSENT_REVISION } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { inspectPinnedFeedCredentialKeys, TRANSITOUS_CATALOG_DIR } from "@openmapx/transitous-core";
import { parseFeedCredentialMapJson } from "@openmapx/transitous-core/feed-credentials";
import { AnchoredDirectory } from "../../../packages/core/src/build-artifacts/filesystem";
import { type DockerRuntimeOptions, runContainedProcess } from "./docker-runtime";
import type { OwnedServiceResolver } from "./owned-services";
import { OpsAgentBusyError, OpsNotWiredError, type OpsRuntime } from "./runtime";

const MANAGED = "/run/secrets/TRANSITOUS_API_KEYS";
const DEFAULT = "/config/transitous/api-keys.json";
/**
 * The host-owned keys directory, relative to the root the agent shares with
 * the host, where a render keeps it and data-manager mounts it from at
 * /config/transitous.
 */
const HOST_KEYS_DIRECTORY = [
  "infra",
  "docker",
  ...services.TRANSITOUS_API_KEYS_DIRECTORY.split("/"),
];
const HOST_KEYS_FILE = [...HOST_KEYS_DIRECTORY, services.TRANSITOUS_API_KEYS_FILENAME];
export function inspectAgentPinnedCredentialKeys(
  infraDir: string,
  pins: CatalogPinSet,
  signal: AbortSignal,
  scope?: Parameters<typeof inspectPinnedFeedCredentialKeys>[0]["scope"],
) {
  return inspectPinnedFeedCredentialKeys({
    catalogDir: join(infraDir, "data", TRANSITOUS_CATALOG_DIR),
    transitousCommit: pinnedTransitousCommit(pins.transitous),
    atlasCommit: pinnedAtlasCommit(pins.transitous),
    scope,
    git: async (args, cwd) =>
      (
        await runContainedProcess("git", ["-C", cwd, ...args], {
          signal,
          timeout: 30000,
          maxBuffer: 5 * 1024 * 1024,
        })
      ).stdout,
  });
}
export function installTransitCredentialsRuntime(
  runtime: OpsRuntime,
  options: {
    rootDir: string;
    sourceToken?: string;
    stack: services.StackPaths;
    ownedServices: OwnedServiceResolver;
    execFile?: DockerRuntimeOptions["execFile"];
  },
) {
  let inspecting = false;
  const docker = options.execFile ?? runContainedProcess;
  runtime["transitCredentials.inspect"] = async (operation, context) => {
    if (inspecting) throw new OpsAgentBusyError();
    inspecting = true;
    try {
      const select = () => {
        const active = readCatalogPinSet(options.rootDir);
        if (!operation.proposalId) return { pair: active, base: active?.generationId ?? null };
        const installation = openControlInstallation({
          infraDir: options.stack.infraDir,
          role: "ops-agent",
        });
        try {
          const proposal = readCatalogProposal({
            rootDir: options.rootDir,
            installation,
            proposalId: operation.proposalId,
          });
          if (!proposal || proposal.baseGenerationId !== (active?.generationId ?? null))
            throw new OpsNotWiredError();
          return { pair: proposal.pins, base: proposal.baseGenerationId };
        } finally {
          closeControlInstallation(installation);
        }
      };
      const selected = select(),
        pair = selected.pair;
      if (!pair || catalogRevisionId(pair) !== operation.catalogRevisionId)
        throw new OpsNotWiredError();
      const requiredKeys = await inspectAgentPinnedCredentialKeys(
        options.stack.infraDir,
        pair,
        context.signal,
      );
      // Configuration is collected through the existing fixed Compose argument builder.
      const config = JSON.parse(
        (
          await docker(
            "docker",
            [...services.stackComposeArgs(options.stack), "config", "--format", "json"],
            {
              signal: context.signal,
              timeout: 30_000,
              maxBuffer: 1024 * 1024,
              env: services.composeEnvironment(),
            },
          )
        ).stdout,
      );
      const env = config.services?.["data-manager"]?.environment ?? {};
      let owner: OpsResultFor<"transitCredentials.inspect">["owner"] = "unset";
      let reason: string | null = null,
        configuredKeys: string[] = [],
        retainedKeys: string[] = [],
        appliedCredentialsRevision: string | null = null,
        hostCredentialsRevision: string | null = null;
      const withDirectory = <T>(
        components: string[],
        read: (directory: AnchoredDirectory) => T,
      ): T => {
        const opened: AnchoredDirectory[] = [];
        try {
          let directory = new AnchoredDirectory(options.rootDir);
          opened.push(directory);
          for (const component of components) {
            directory = directory.directory(component);
            opened.push(directory);
          }
          return read(directory);
        } finally {
          for (const directory of opened.reverse()) directory.close();
        }
      };
      const readMap = (components: string[]) => {
        const parents = components.slice(0, -1),
          file = components.at(-1);
        if (file === undefined) throw new OpsNotWiredError();
        return withDirectory(parents, (directory) => {
          const before = lstatSync(directory.name(file), { bigint: true });
          const bytes = directory.read(file, 1024 * 1024, false);
          const after = lstatSync(directory.name(file), { bigint: true });
          const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const;
          if (fields.some((field) => before[field] !== after[field])) throw new OpsNotWiredError();
          if (!options.sourceToken) throw new OpsNotWiredError();
          hostCredentialsRevision = createHmac("sha256", options.sourceToken)
            .update("openmapx-host-transit-credentials-v1\0")
            .update(JSON.stringify(components))
            .update("\0")
            .update(
              JSON.stringify([
                String(after.dev),
                String(after.ino),
                String(after.size),
                String(after.mtimeNs),
                String(after.ctimeNs),
              ]),
            )
            .update("\0")
            .update(bytes)
            .digest("hex");
          const values = parseFeedCredentialMapJson(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          );
          retainedKeys = Object.keys(values).sort();
          return values;
        });
      };
      if (env.TRANSITOUS_API_KEYS_PATH) {
        owner = "environment";
        reason =
          "TRANSITOUS_API_KEYS_PATH is managed on the host. Update that file on the host or explicitly remove the override.";
      } else if (env.TRANSITOUS_API_KEYS_FILE && env.TRANSITOUS_API_KEYS_FILE !== MANAGED) {
        owner = "environment";
        reason = "TRANSITOUS_API_KEYS_FILE is managed on the host.";
      } else if (env.TRANSITOUS_API_KEYS_FILE === MANAGED) {
        owner = "vault";
        const revision = services.currentConfigurationGeneration(options.stack.infraDir);
        if (!revision) throw new OpsNotWiredError();
        const components = [
          "infra",
          "docker",
          ...services.CONFIGURATION_GENERATIONS.split("/"),
          revision,
          services.GENERATED_SECRETS_DIRNAME,
          "data-manager",
          "TRANSITOUS_API_KEYS",
        ];
        const values = readMap(components);
        configuredKeys = Object.keys(values)
          .filter((key) => values[key] !== "")
          .sort();
        const owned = (await options.ownedServices.inspectOwnedServices(context.signal)).filter(
          (service) => service.serviceId === "data-manager",
        );
        const [dataManager] = owned;
        if (owned.length === 1 && dataManager?.state === "running") {
          const observed = JSON.parse(
            (
              await docker(
                "docker",
                ["container", "inspect", "--format", "{{json .}}", dataManager.containerId],
                {
                  signal: context.signal,
                  timeout: 15_000,
                  maxBuffer: 256 * 1024,
                },
              )
            ).stdout,
          );
          const environment: string[] = observed?.Config?.Env ?? [];
          const mounts: { Source?: string; Destination?: string; RW?: boolean }[] =
            observed?.Mounts ?? [];
          const mount = mounts.filter((item) => item.Destination === MANAGED && item.RW === false);
          const mountedSource = mount.length === 1 ? mount[0]?.Source : undefined;
          const expected = join(options.rootDir, ...components),
            canonicalExpected = join(realpathSync(options.rootDir), ...components),
            stableBase = services.configurationGenerationBasePath(options.stack.infraDir, revision),
            canonicalStableBase = services.configurationGenerationBasePath(
              realpathSync(options.stack.infraDir),
              revision,
            ),
            allowedSources = [
              expected,
              canonicalExpected,
              ...[stableBase, canonicalStableBase].map((base) =>
                join(
                  base,
                  services.GENERATED_SECRETS_DIRNAME,
                  "data-manager",
                  "TRANSITOUS_API_KEYS",
                ),
              ),
            ];
          if (
            mountedSource &&
            allowedSources.includes(mountedSource) &&
            environment.includes(`TRANSITOUS_API_KEYS_FILE=${MANAGED}`) &&
            !environment.some(
              (item) =>
                item.startsWith("TRANSITOUS_API_KEYS_PATH=") &&
                item !== "TRANSITOUS_API_KEYS_PATH=",
            )
          ) {
            const a = lstatSync(expected),
              b = lstatSync(mountedSource);
            if (
              a.isFile() &&
              b.isFile() &&
              !b.isSymbolicLink() &&
              a.dev === b.dev &&
              a.ino === b.ino &&
              realpathSync(expected) === realpathSync(mountedSource)
            )
              appliedCredentialsRevision = services.readAppliedTransitCredentialsRevision(
                options.stack.infraDir,
              );
          }
        }
        if (services.currentConfigurationGeneration(options.stack.infraDir) !== revision)
          throw new OpsNotWiredError();
      } else {
        try {
          const values = readMap(HOST_KEYS_FILE);
          owner = "file";
          configuredKeys = Object.keys(values)
            .filter((key) => values[key] !== "")
            .sort();
          reason = `The existing ${DEFAULT} file is host-owned. Manage it on the host; it is never adopted automatically.`;
        } catch (error) {
          const entries = withDirectory(HOST_KEYS_DIRECTORY, (directory) =>
            directory.listBounded(1024),
          );
          if (entries.includes(services.TRANSITOUS_API_KEYS_FILENAME)) throw error;
          owner = "unset";
        }
      }
      let consumedCredentialsRevision: string | null =
        owner === "vault" ? appliedCredentialsRevision : null;
      if (owner === "file" || owner === "unset") {
        const initialHostRevision = hostCredentialsRevision;
        const owned = (await options.ownedServices.inspectOwnedServices(context.signal)).filter(
          (service) => service.serviceId === "data-manager" && service.state === "running",
        );
        const [runningDataManager] = owned;
        if (owned.length === 1 && runningDataManager) {
          const observed = JSON.parse(
            (
              await docker(
                "docker",
                ["container", "inspect", "--format", "{{json .}}", runningDataManager.containerId],
                { signal: context.signal, timeout: 15000, maxBuffer: 256 * 1024 },
              )
            ).stdout,
          );
          const environment: string[] = observed?.Config?.Env ?? [],
            mounts: { Source?: string; Destination?: string; RW?: boolean }[] =
              observed?.Mounts ?? [];
          const matches = mounts.filter(
            (mount) =>
              mount.Destination === "/config/transitous" &&
              mount.RW === false &&
              typeof mount.Source === "string",
          );
          const mountedDirectory = matches.length === 1 ? matches[0]?.Source : undefined;
          if (
            mountedDirectory &&
            !environment.some(
              (value) =>
                value.startsWith("TRANSITOUS_API_KEYS_PATH=") &&
                value !== "TRANSITOUS_API_KEYS_PATH=",
            ) &&
            !environment.some(
              (value) =>
                value.startsWith("TRANSITOUS_API_KEYS_FILE=") &&
                value !== "TRANSITOUS_API_KEYS_FILE=" &&
                value !== `TRANSITOUS_API_KEYS_FILE=${DEFAULT}`,
            )
          ) {
            const expectedDirectory = join(options.rootDir, ...HOST_KEYS_DIRECTORY);
            const source = lstatSync(expectedDirectory),
              target = lstatSync(mountedDirectory);
            if (
              source.isDirectory() &&
              target.isDirectory() &&
              !target.isSymbolicLink() &&
              source.dev === target.dev &&
              source.ino === target.ino &&
              realpathSync(expectedDirectory) === realpathSync(mountedDirectory)
            ) {
              if (owner === "file") {
                readMap(HOST_KEYS_FILE);
                if (hostCredentialsRevision === initialHostRevision)
                  consumedCredentialsRevision = hostCredentialsRevision;
              } else if (
                !withDirectory(HOST_KEYS_DIRECTORY, (directory) =>
                  directory.listBounded(1024),
                ).includes(services.TRANSITOUS_API_KEYS_FILENAME)
              )
                consumedCredentialsRevision = TRANSIT_CREDENTIALS_ABSENT_REVISION;
            }
          }
        }
      }
      const current = select();
      if (
        !current.pair ||
        catalogRevisionId(current.pair) !== operation.catalogRevisionId ||
        current.base !== selected.base
      )
        throw new OpsNotWiredError();
      return {
        catalogRevisionId: operation.catalogRevisionId,
        requiredKeys,
        owner,
        editable: owner === "vault" || owner === "unset",
        reason,
        configuredKeys,
        retainedKeys,
        appliedCredentialsRevision,
        consumedCredentialsRevision,
        hostCredentialsRevision: owner === "file" ? hostCredentialsRevision : null,
      };
    } catch (error) {
      if (error instanceof OpsAgentBusyError || error instanceof OpsNotWiredError) throw error;
      throw new OpsNotWiredError();
    } finally {
      inspecting = false;
    }
  };
}
