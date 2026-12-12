import {configurationPolicyRevision} from "../configured-resource-authority";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_HELPER_IMAGE_LABEL,
  opsOperationFingerprint,
  prepareConfigurationCandidate,
  type TrustedConfigurationPayload,
  type OpsOperation,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { type LeaseStore, provisionControlDirectories } from "@openmapx/core/build-artifacts";
import { CommunityRepositoryStore } from "../community-repositories";
import type { DockerRuntimeOptions } from "../docker-runtime";
import { createProductionRegistryResourceClaimer } from "../policy";
import {
  createProductionOpsRuntime,
  productionOwnedServices,
  serviceActionAuthority,
} from "../production-runtime";
import { createTrustedConfigurationAuthorityLoader } from "../trusted-configuration-authority";
import { configurationCandidateSource } from "../configuration-candidate-source";
import { configurationPayloadSource } from "../data-transit-resource-source";
import { dispatchOpsOperation, type OpsRuntime } from "../runtime";
import { testExecution } from "./execution";
import { createDefaultFixedCli, inspectReleaseAuthority } from "../administrative-runtime";
import { runContainedProcess } from "../docker-runtime";

export async function ownedServiceHost(options: { configurationReleaseMetadata?:boolean; runningRelease?: services.ReleaseManifest;configurationHelperReleaseInventory?:boolean; configurationHelperLaunchResponseLoss?:boolean; selectedRoots?:string[]; configurationHelperVersion?:string; environment?:Record<string,Record<string,string>>; resources?:Record<string,{memory?:string;cpus?:string}>; capabilities?:Record<string,string[]>; extraServiceIds?:string[]; coordinatorDependency?:boolean; nestedRootSegments?:number; imageReferences?:Record<string,{image:string;tag:string;digest?:string}>; schemas?: Record<string, Record<string, unknown>>; withHardlinks?: boolean; withCoordinator?: boolean; defaultCliEntry?: string; competeAfterDefaultCli?: boolean; actualComposeConfig?: boolean; composeConfigIO?: DockerRuntimeOptions["execFile"]; leases?: Pick<LeaseStore, "list"> } = {}) {
  const withCoordinator = options.withHardlinks || options.withCoordinator;
  // Compose labels use the canonical -f path on every recreation, including
  // hosts where the system temporary directory has a symlinked ancestor.
  const cleanupRoot = mkdtempSync(join(realpathSync(tmpdir()), "openmapx-owned-"));
  const root=join(cleanupRoot,...Array.from({length:options.nestedRootSegments??0},(_,index)=>`${index}${"x".repeat(79)}`));
  mkdirSync(root,{recursive:true,mode:0o755});
  chmodSync(root, 0o755);
  const infraDir = join(root, "infra/docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(infraDir, ".env"), `UID=${process.geteuid?.() ?? 0}\nGID=${process.getegid?.() ?? 0}\n`, { mode: 0o600 });
  mkdirSync(join(root, "services"), { mode: 0o755 });
  mkdirSync(join(root, "custom_integrations"), { mode: 0o755 });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n", { mode: 0o644 });
  const loaded: services.LoadedService[] = (options.configurationHelperReleaseInventory ? [...services.RELEASE_BUILT_IN_SERVICE_IDS] : [
    "motis",
    "ops-agent",
    "api",
    "traefik",
    "postgis",
    "redis",
    ...(withCoordinator ? ["data-manager"] : []),
    ...(options.extraServiceIds ?? []),
  ]).map((id) => ({
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      ...(options.capabilities?.[id]?{provides:options.capabilities[id]}:{}),
      container: {...(options.environment?.[id]?{environment:options.environment[id]}:{}),...(options.resources?.[id]??{}),...(options.capabilities?.[id]?{expose:[8080]}:{}),...(options.imageReferences?.[id] ?? { image: `example/${id}`, tag: "1" }),
        ...(options.coordinatorDependency && id==="motis"?{dependsOn:[{service:"data-manager"}]}:{})},
      ...(options.schemas?.[id] ? { configSchema: options.schemas[id] } : {}),
      ...(options.withHardlinks && id === "motis" ? {
        produces: [{ type: "osm-pbf", sourceDir: "data/source-osm" }],
        consumes: [{ type: "osm-pbf", mountAt: "/input", readOnly: true, required: true }],
      } : {}),
    },
    directory: join(root, "services", id),
    enabled: true,
    isBuiltIn: true,
  }));
  for (const service of loaded) {
    mkdirSync(service.directory, { recursive: true, mode: 0o755 });
    writeFileSync(join(service.directory, "service.json"), JSON.stringify(service.manifest), { mode: 0o644 });
  }
  // Selecting Traefik requires its actual release-owned static configuration.
  // Seed source bytes before authority capture and generation validation.
  const traefikConfig = join(root, "services", "traefik", "config");
  mkdirSync(traefikConfig, { recursive: true, mode: 0o755 });
  writeFileSync(
    join(traefikConfig, "traefik.yml"),
    readFileSync(new URL("../../../../services/traefik/config/traefik.yml", import.meta.url)),
    { mode: 0o644 },
  );
  const releaseInventory = options.configurationHelperReleaseInventory ? await services.captureReleaseServiceAuthority(root) : undefined;
  const loadAuthority = createTrustedConfigurationAuthorityLoader({
    rootDir: root,
    builtInServices: loaded,
    ...(releaseInventory ? {builtInAuthorityDigest:releaseInventory.digest} : {}),
  });
  const initial = await services.commitConfigurationGeneration({
    infraDir,
    services: loaded,
    input: {
      domain: "example.test",
      selectedRoots: options.selectedRoots ?? [...(withCoordinator ? ["data-manager", "motis"] : ["motis"]),...(options.extraServiceIds??[])],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    ownedServiceGenerations: [],
    // An installation from a release pins it, as the release it runs.
    ...(options.runningRelease ? { release: options.runningRelease } : {}),
    // The host's one local image, recorded as the CLI records what is present.
    imageIds: async (references) =>
      Object.fromEntries(Object.keys(references).map((id) => [id, `sha256:${"b".repeat(64)}`])),
  });
  services.writeServiceSelectionFile(infraDir, options.selectedRoots ?? [...(withCoordinator ? ["data-manager", "motis"] : ["motis"]),...(options.extraServiceIds??[])]);
  const composePath = services.currentConfigurationFile(infraDir, services.GENERATED_COMPOSE_FILE);
  const firstCompose = realpathSync(composePath);
  const stack = {
    infraDir,
    composePath,
  };
  const imageId = `sha256:${"b".repeat(64)}`;
  const motis = loaded.find(s=>s.manifest.id==="motis");
  if (!motis) throw Error("Fixture stack has no motis service");
  const row = {
    Id: "a".repeat(64),
    Image: imageId,
    State: "running",
    // What the inspect template prints for a container without a health check.
    Health: "none",
    StartedAt: "2026-11-30T08:00:00.000000000Z" as string,
    RestartCount: 0,
    ConfigImage: services.serviceContainerImageReference(motis.manifest.container),
    Labels: {
      "com.docker.compose.project": services.STACK_PROJECT,
      "com.docker.compose.service": "motis",
      "com.docker.compose.version": "5.7.2",
      "com.docker.compose.project.working_dir": dirname(firstCompose),
      "com.docker.compose.project.config_files": firstCompose,
    },
  };
  let rows = [row];
  let rawListing: string | undefined;
  let malformedInspect = false;
  let runtimeInspections: Record<string, unknown> = {};
  let runtimeSecretBytes: Record<string, string> = {};
  const calls: string[][] = [];
  const actualComposeConfig = options.actualComposeConfig;
  const composeConfigIO = options.composeConfigIO;
  const configurationHelperVersion=options.configurationHelperVersion;
  let creatingProcess:
    | ((args: readonly string[], signal: AbortSignal) => Promise<void>)
    | undefined;
  let inventoryProcess: (() => Promise<void>) | undefined;
  let removingProcess: ((args: readonly string[]) => Promise<void>) | undefined;
  let imagePullProcess: ((reference:string,signal:AbortSignal)=>Promise<void>) | undefined;
  const imageIdentities = new Map<string,string>();
  // References that are not on the host until a pull of them succeeds.
  const unpulledImages = new Set<string>();
  let registryDown = false;
  const optionsForHelperLaunchResponseLoss = options.configurationHelperLaunchResponseLoss;
  const helperContainers = new Map<string, { Id: string; Image: string; State: { Running: boolean; ExitCode: number }; Config: { Labels: Record<string, string> } }>();
  // Runs the helper a `docker run` started; resolves with its exit code.
  let helperProcess: ((env: Record<string, string>) => Promise<number>) | undefined;
  const helperById = (id: string | undefined) => [...helperContainers.values()].find((value) => value.Id === id);
  // A fake Docker call without an argument the real CLI requires is a test bug.
  const arg = (values: readonly string[], index: number) => {
    const value = values.at(index);
    if (value === undefined) throw Error(`Fake Docker call lacks argument ${index}: ${values.join(" ")}`);
    return value;
  };
  const valueAfter = (values: readonly string[], flag: string) => {
    const at = values.indexOf(flag);
    if (at < 0) throw Error(`Fake Docker call lacks ${flag}: ${values.join(" ")}`);
    return arg(values, at + 1);
  };
  const releaseMetadata = options.configurationReleaseMetadata;
  // Release helpers that ran a plan and have not been removed, by container name.
  const releaseHelpers = new Set<string>();
  // Release helpers of an update's attempts, by container name.
  const updateHelpers = new Map<string, { Id: string; attemptId: string; state: "running" | "exited" }>();
  // Runs the release helper an update's `docker run` starts; resolves with its exit code.
  let releaseHelperProcess: ((env: Record<string, string>) => Promise<number>) | undefined;
  // The `--env` values of a `docker run`.
  const runEnvironment = (args: readonly string[]) => {
    const env: Record<string, string> = {};
    args.forEach((value, index) => {
      const pair = args[index - 1] === "--env" ? value.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s) : null;
      if (pair) env[arg(pair, 1)] = arg(pair, 2);
    });
    return env;
  };
  const execFile: NonNullable<DockerRuntimeOptions["execFile"]> = async (_file, args, options) => {
    calls.push([...args]);
    let stdout = "";
    if (releaseMetadata && args[0] === "run" && args.includes("--name") && valueAfter(args, "--name").startsWith("openmapx-release-helper-")) {
      const attemptFile = args.find((value) => value.startsWith("OPENMAPX_RELEASE_HELPER_ATTEMPT="))?.slice("OPENMAPX_RELEASE_HELPER_ATTEMPT=".length);
      if (!attemptFile) throw Error("Release helper launch lacks its attempt");
      const attempt = JSON.parse(readFileSync(attemptFile, "utf8")) as { version: number; mode: string; to: { manifest: string; imagePrefix: string } };
      if (attempt.mode === "apply" || attempt.mode === "resolve") {
        // The helper of an update's attempt runs what the test gives it.
        const name = valueAfter(args, "--name");
        if (!releaseHelperProcess) throw Error("No release helper process for an update");
        if (updateHelpers.has(name)) throw Error("Duplicate release helper launch");
        const container = { Id: randomBytes(32).toString("hex"), attemptId: arg(valueAfter(args, "--label").split("="), 1), state: "running" as "running" | "exited" };
        updateHelpers.set(name, container);
        void releaseHelperProcess(runEnvironment(args)).catch(() => 1).then(() => {
          container.state = "exited";
        });
        return { stdout: container.Id, stderr: "" };
      }
      // The candidate's release helper in plan mode: it changes nothing but
      // its plan, which names the candidate's pinned images and the
      // release-pinned services the host runs.
      if (attempt.mode !== "plan") throw Error("Unexpected release helper mode");
      const running = new Set(rows.map((value) => value.Labels["com.docker.compose.service"]));
      const pinned = services.RELEASE_PINNED_SERVICE_IDS.filter((id) => running.has(id));
      services.writeReleaseRecordAtomically(join(dirname(attemptFile), "plan.json"), {
        version: attempt.version,
        images: Object.values(services.parseReleaseManifest(attempt.to.manifest, attempt.to.imagePrefix).images),
        recreate: pinned.length > 0 ? services.selfUpdateServiceOrder(pinned) : [],
      });
      releaseHelpers.add(valueAfter(args, "--name"));
      stdout = "f".repeat(64);
    } else if (args[0] === "container" && args[1] === "wait" && releaseHelpers.has(arg(args, 2))) {
      stdout = "0\n";
    } else if (args[0] === "container" && args[1] === "rm" && releaseHelpers.has(arg(args, -1))) {
      releaseHelpers.delete(arg(args, -1));
    } else if (releaseMetadata && args[0] === "container" && args[1] === "ls" && args.some((value) => value.startsWith(`label=${RELEASE_HELPER_CONTAINER_LABEL}`))) {
      // An update's release helpers by their label, as `{{.ID}} {{.State}}`
      // or `{{.Label "…"}} {{.State}}` prints them.
      const filter = valueAfter(args, "--filter").slice("label=".length);
      const wanted = filter.includes("=") ? filter.slice(filter.indexOf("=") + 1) : undefined;
      const byId = valueAfter(args, "--format").startsWith("{{.ID}}");
      stdout = [...updateHelpers.values()]
        .filter((value) => wanted === undefined || value.attemptId === wanted)
        .map((value) => `${byId ? value.Id : value.attemptId} ${value.state}\n`)
        .join("");
    } else if (args[0] === "stop" && updateHelpers.has(arg(args, -1))) {
      const stopped = updateHelpers.get(arg(args, -1));
      if (stopped) stopped.state = "exited";
    } else if (args[0] === "rm" && updateHelpers.has(arg(args, -1))) {
      updateHelpers.delete(arg(args, -1));
    } else if (configurationHelperVersion !== undefined && args[0] === "run") {
      const name = valueAfter(args, "--name"), label = valueAfter(args, "--label");
      if (!name.startsWith("openmapx-configuration-handoff-") || !label.startsWith("openmapx.configuration-handoff=")) throw Error("Unexpected helper launch");
      if (helperContainers.has(name)) throw Error("Duplicate helper launch");
      const Id = "e".repeat(64);
      const container = { Id, Image: imageId, State: { Running: helperProcess !== undefined, ExitCode: 0 }, Config: { Labels: { "openmapx.configuration-handoff": arg(label.split("="), 1) } } };
      helperContainers.set(name, container);
      if (helperProcess) {
        void helperProcess(runEnvironment(args)).catch(() => 1).then((code) => {
          container.State = { Running: false, ExitCode: code };
        });
      }
      stdout = Id;
      if (optionsForHelperLaunchResponseLoss) throw Error("Named lost Docker launch response");
    } else if (args[0] === "ps" && args.includes("--filter")) {
      const label = valueAfter(args, "--filter").replace(/^label=/, "").split("=");
      stdout = [...helperContainers.values()].filter((value) => value.Config.Labels[arg(label, 0)] === label[1]).map((value) => value.Id).join("\n");
    } else if (args[0] === "container" && args[1] === "inspect" && args[3] === "{{json .State}}" && helperById(args[4])) {
      stdout = JSON.stringify(helperById(args[4])?.State);
    } else if (args[0] === "rm" && helperById(args[1])) {
      for (const [name, value] of helperContainers) if (value.Id === args[1]) helperContainers.delete(name);
    } else if (args[0] === "container" && args[1] === "inspect" && helperContainers.has(arg(args, -1))) {
      stdout = JSON.stringify(helperContainers.get(arg(args, -1)));
    } else if(configurationHelperVersion!==undefined && args[0]==="container" && args[1]==="inspect" && args[2]==="--format" && (["{{.Image}}","{{.Config.User}}","{{json .HostConfig.GroupAdd}}","{{json .Mounts}}"].includes(args[3]??""))) {
      const selected=rows.find(row=>row.Id===args[4]);
      if(!selected)throw Error("Named helper prerequisite container unavailable");
      const format=args[3];
      if(format==="{{.Image}}")stdout=selected.Image;
      else if(format==="{{.Config.User}}")stdout=`${process.getuid?.()??0}:${process.getgid?.()??0}`;
      else if(format==="{{json .HostConfig.GroupAdd}}")stdout="[]";
      else if(format==="{{json .Mounts}}")stdout=JSON.stringify([{Type:"bind",RW:true,Destination:"/var/run/docker.sock",Source:"/var/run/docker.sock"},{Type:"bind",RW:true,Destination:root,Source:root}]);
      else throw Error("Unexpected fixed helper prerequisite format");
    } else if(configurationHelperVersion!==undefined && args[0]==="image" && args[1]==="inspect" && args[3]?.includes("openmapx.configuration-handoff.version")) {
      if(args.at(-1)!==imageId)throw Error("Unexpected old helper image");
      stdout=configurationHelperVersion;
    } else if (releaseMetadata && args[0] === "image" && args[1] === "inspect" && args[3]?.includes(RELEASE_HELPER_IMAGE_LABEL)) {
      // Every candidate image speaks release-helper interface version 1.
      stdout = "1\n";
    } else if (args[0] === "container" && args[1] === "ls" && args.includes("label=com.docker.compose.service=ops-agent")) {
      // The agent looks up its own running service container.
      stdout = rows.filter((value) => value.Labels["com.docker.compose.service"] === "ops-agent" && value.State === "running").map((value) => value.Id).join("\n");
    } else if (args[0] === "container" && args[1] === "ls" && args.some((value) => value.startsWith("id="))) {
      const id = args.find((value) => value.startsWith("id="))?.slice(3) ?? "";
      stdout = rows.filter((row) => row.Id.startsWith(id)).map((row) => row.Id).join("\n");
    } else if (args[0] === "container" && args[1] === "ls") {
      stdout = rawListing ?? rows.map((r) => r.Id).join("\n");
      const pending = inventoryProcess;
      inventoryProcess = undefined;
      await pending?.();
    } else if (args[0] === "container" && args[1] === "inspect" && args[3] === "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}") {
      // A container's health as Docker prints it for this format; the synthetic
      // containers report none unless a test gives one a healthcheck state.
      const inspected = (runtimeInspections[arg(args, 4)] ?? rows.find((row) => row.Id === args[4])) as { State?: { Health?: { Status?: string } } } | undefined;
      stdout = inspected?.State?.Health?.Status ?? "none";
    } else if (args[0] === "container" && args[1] === "inspect" && !malformedInspect && args[3]?.startsWith('{"Id":{{json .Id}}')) {
      // The inventory's inspect: Docker exits 1 when a listed container no
      // longer exists, which the agent's contained runner reports without
      // Docker's output.
      const ids = args.slice(4);
      if (ids.some((id) => !rows.some((row) => row.Id === id))) throw Error("Contained process failed");
      stdout = ids.flatMap((id) => rows.filter((row) => row.Id === id)).map((r) => JSON.stringify(r)).join("\n");
    } else if (args[0] === "container" && args[1] === "inspect" && args[3] === "{{json .Mounts}}" && rows.some((row) => row.Id === args[4])) {
      stdout = "[]";
    } else if (args[0] === "container" && args[1] === "inspect" && args[3] === '{{json (index .Config "StopTimeout")}}') {
      if (!rows.some((row) => row.Id === args[4])) throw Error("Contained process failed");
      stdout = "null\n";
    } else if (args[0] === "container" && args[1] === "stop") {
      const target = rows.find((row) => row.Id === args.at(-1));
      if (!target) throw Error("Contained process failed");
      target.State = "exited";
      stdout = target.Id;
    } else if (args[0] === "container" && args[1] === "inspect")
      stdout = malformedInspect ? "{" : args[3] === "{{json .}}"
        ? args.slice(4).map(id => JSON.stringify(runtimeInspections[id] ?? null)).join("\n") : rows.map((r) => JSON.stringify(r)).join("\n");
    else if (args[0] === "container" && args[1] === "exec" && args[3] === "base64") {
      const record = runtimeInspections[arg(args, 2)] as { Mounts?: { Source?: string; Destination: string }[] } | undefined,
        source = record?.Mounts?.find(value => value.Destination === args[4])?.Source;
      if (!source) throw Error("Synthetic Docker secret mount unavailable");
      stdout = runtimeSecretBytes[`${args[2]}:${args[4]}`] ?? readFileSync(source).toString("base64");
    } else if (args[0] === "compose" && args.includes("ps"))
      stdout = JSON.stringify(rows.map(row => ({ Service: row.Labels["com.docker.compose.service"], State: row.State, Health: "" })));
    else if (args.join(" ") === "compose version --short") stdout = "5.7.2\n";
    else if (args[0] === "compose" && args.includes("config"))
      stdout = composeConfigIO ? (await composeConfigIO("docker", args, options)).stdout : actualComposeConfig ? (await runContainedProcess("docker", args, options)).stdout : JSON.stringify({
        services: Object.fromEntries(
          loaded.map((s) => [
            s.manifest.id,
            { image: services.serviceContainerImageReference(s.manifest.container) },
          ]),
        ),
      });
    else if (releaseMetadata && args[0] === "info") stdout="linux/amd64";
    else if (registryDown && ((args[0] === "manifest" && args[1] === "inspect") || (args[0] === "image" && args[1] === "pull"))) throw Error("registry unavailable");
    else if (releaseMetadata && args[0] === "manifest" && args[1] === "inspect") stdout=JSON.stringify({schemaVersion:2,config:{digest:`sha256:${"c".repeat(64)}`,size:128},layers:[{digest:`sha256:${"d".repeat(64)}`,size:512}]});
    else if (args[0] === "image" && args[1] === "inspect" && unpulledImages.has(arg(args, -1))) throw Error("No such image");
    else if (releaseMetadata && args[0] === "image" && args[1] === "inspect" && args[3] === "{{json .}}") stdout=JSON.stringify({Id:imageIdentities.get(arg(args, -1))??imageId,RepoDigests:[args.at(-1)],Os:"linux",Architecture:"amd64"});
    else if (args[0] === "image" && args[1] === "inspect") stdout = imageIdentities.get(arg(args, -1)) ?? imageId;
    else if (args[0] === "image" && args[1] === "pull") {
      await imagePullProcess?.(arg(args, -1),options.signal);
      unpulledImages.delete(arg(args, -1));
    }
    else if (args[0] === "compose" && args.includes("up"))
      await creatingProcess?.(args, options.signal);
    else if (args[0] === "compose" && args.includes("rm"))
      await removingProcess?.(args);
    else if (args[0] === "stop") {
      const stopped = rows.find((candidate) => candidate.Id === args[1]);
      if (stopped) stopped.State = "exited";
    } else if (args[0] === "logs") stdout = "retained log\n";
    return { stdout, stderr: "" };
  };
  const repositories = new CommunityRepositoryStore({
    rootDir: root,
    uid: process.geteuid?.() ?? 0,
    loadAuthority,
    clone: async ({ targetDir }) => {
      mkdirSync(targetDir, { recursive: true, mode: 0o755 });
      writeFileSync(
        join(targetDir, "service.json"),
        JSON.stringify({
          id: "community-live",
          name: "Community",
          version: "1.0.0",
          platform: "1.0",
          quality: "community",
          container: {
            image: "example/community-live",
            tag: "1",
            digest: `sha256:${"b".repeat(64)}`,
            memory: "256m",
          },
        }),
        { mode: 0o644 },
      );
      return { directory: targetDir, commit: "1".repeat(40) };
    },
  });
  await repositories.recover();
  mkdirSync(join(infraDir, "data"), { mode: 0o700, recursive: true });
  await provisionControlDirectories(infraDir);
  const token = Buffer.alloc(32, 17).toString("base64url");
  let competingRevisionId: string | undefined;
  const defaultCli = options.defaultCliEntry ? createDefaultFixedCli(root, options.defaultCliEntry) : undefined;
  const reopenRuntime = () => createProductionOpsRuntime({
    rootDir: root,
    stack,
    loadAuthority,
    communityRepositories: repositories,
    ...(defaultCli ? { runFixedCli: async (...args: Parameters<typeof defaultCli>) => {
      await defaultCli(...args);
      if (options.competeAfterDefaultCli) competingRevisionId = (await services.commitConfigurationGeneration({ infraDir, services: loaded,
        input: { ...services.readAppliedConfiguration(infraDir), domain: "example.test", selectedRoots: withCoordinator ? ["data-manager", "motis"] : ["motis"] } })).revisionId;
    } } : {}),
    candidateSource: configurationCandidateSource(infraDir),
    apiToken: token,
    ...(options.leases ? { leases: options.leases } : {}),
    docker: {
      execFile,
      fileExists: existsSync,
      followLogs: async (_file, args, options) => {
        calls.push([...args]);
        options.onLine("stdout", "retained follow");
        return { lines: 1, truncated: false };
      },
    },
  });
  mkdirSync(configurationCandidateSource(infraDir).directory, { recursive: true, mode: 0o700 });
  const runtime = await reopenRuntime();
  const authority = await loadAuthority();
  const trustedData = configurationPayloadSource;
  const createResourceClaimer = (ownerRuntime: OpsRuntime) => createProductionRegistryResourceClaimer({
    services: authority.services.map((s) => ({
      serviceId: s.manifest.id,
      enabled: s.enabled,
      isBuiltIn: s.isBuiltIn,
      selectionAuthority: s,
    })),
    integrationIds: [],
    loadAuthority: async () => {
      const a = await loadAuthority();
      return {
        revisionId: configurationPolicyRevision(a.revisionId),
        services: a.services.map((s) => ({
          serviceId: s.manifest.id,
          enabled: s.enabled,
          isBuiltIn: s.isBuiltIn,
          selectionAuthority: s,
        })),
        integrationIds: [...a.integrationSchemas.keys()],
        retiredServiceIds: (a.retiredServices ?? []).map((service) => service.serviceId),
      };
    },
    enabledServiceIds: (authorityServices, retiredIds) =>
      services.readAppliedServiceIds(
        infraDir,
        authorityServices.map((service) => service.selectionAuthority),
        { ignoredIds: retiredIds },
      ) ?? new Set(),
    trustedData,
    resourceAuthority: {
      allowRelease: (kind, releaseId) =>
        kind === "release.images.pull" && inspectReleaseAuthority(root, releaseId),
    },
    ownedServices: productionOwnedServices(ownerRuntime),
    serviceMetadata: (ss) => ss.map((s) => ({ ...s, buildable: false,
      creationDependencies:services.serviceCreationDependencyIds(ss.map(value=>value.selectionAuthority),[s.serviceId]) })),
  });
  const claimer = createResourceClaimer(runtime);
  const context = async (
    operation: OpsOperation,
    signal: AbortSignal = new AbortController().signal,
    payload?: TrustedConfigurationPayload,
  ) => {
    const claim = await claimer.claim(operation, opsOperationFingerprint(operation), signal, {
      role: "api",
      operationKey: testExecution().operationKey,
    });
    if (!claim) throw new Error("Admission denied");
    return {
      execution: testExecution(),
      signal,
      emitLog() {},
      claim: payload
        ? { ...claim, capability: { ...claim.capability, trustedConfiguration: payload } }
        : claim,
    };
  };
  let counter = 0;
  const select = async (selectedRoots: string[]) => {
    const inspection = { kind: "configuration.sources.inspect" } as const;
    const source = await dispatchOpsOperation(runtime, inspection, await context(inspection));
    const payload = {
      domain: "example.test",
      selectedRoots,
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    };
    const sealed = prepareConfigurationCandidate({
      role: "api",
      nonce: `nonce_ownership_${String(++counter).padStart(12, "0")}`,
      operationKey: testExecution().operationKey,
      operationForRevision: (revisionId, payloadDigest) => ({
        kind: "serviceSelection.apply",
        expectedSourceRevision: source.sourceRevision,
        coordinatorMode: "ensure-running",
        revisionId,
        payloadDigest,
        expectedCurrentRevisionId: services.currentConfigurationGeneration(infraDir),
      }),
      payload,
    });
    const ctx = await context(sealed.operation, undefined, payload);
    return dispatchOpsOperation(runtime, sealed.operation, ctx);
  };
  const deselect = () => select([]);
  return {
    root,
    cleanupRoot,
    token,
    /** The agent's own candidate store, which the API fills through typed operations. */
    candidates: configurationCandidateSource(infraDir).directory,
    infraDir,
    loaded,
    initial,
    /**
     * The image the initial generation names for `serviceId`: the running
     * release's pin for a release-pinned service, else the manifest's own
     * reference. The owned-service inventory owns a container only when its
     * configured image is this one.
     */
    serviceImage(serviceId: string) {
      const service = loaded.find((value) => value.manifest.id === serviceId);
      if (!service) throw Error("Named fixture service unavailable");
      const pins: Readonly<Record<string, string>> = options.runningRelease ? services.releaseServiceImages(options.runningRelease) : {};
      return pins[serviceId] ?? services.serviceContainerImageReference(service.manifest.container);
    },
    get competingRevisionId() { return competingRevisionId; },
    firstCompose,
    stack,
    runtime,
    reopenRuntime,
    repositories,
    claimer,
    createResourceClaimer,
    row,
    calls,
    execFile,
    loadAuthority,
    context,
    deselect,
    select,
    owned: productionOwnedServices(runtime),
    actionAuthority: async () => serviceActionAuthority(await loadAuthority(), infraDir),
    setCreatingProcess(value: typeof creatingProcess) {
      creatingProcess = value;
    },
    setRemovingProcess(value: typeof removingProcess) { removingProcess = value; },
    /** Runs the configuration helper each helper `docker run` starts. */
    setHelperProcess(value: typeof helperProcess) { helperProcess = value; },
    helperContainers: () => [...helperContainers.values()],
    /** Runs the release helper each update attempt's `docker run` starts. */
    setReleaseHelperProcess(value: typeof releaseHelperProcess) { releaseHelperProcess = value; },
    /** An update's release helper containers that were not removed. */
    releaseHelperContainers: () => [...updateHelpers.values()],
    /**
     * Commits a release's generation as its helper does: the current
     * generation's configuration with the release's pins, under `revisionId`,
     * while `expectedCurrentRevisionId` is still current.
     */
    async commitReleaseGeneration(input: { release: services.ReleaseManifest; revisionId: string; expectedCurrentRevisionId: string; ociDigest: string | null }) {
      const current = services.currentConfigurationGeneration(infraDir);
      if (!current) throw Error("No configuration generation is current");
      const { release: _previous, ...saved } = services.readGenerationConfiguration(infraDir, current);
      return services.commitConfigurationGeneration({
        infraDir,
        services: loaded,
        input: saved,
        release: input.release,
        revisionId: input.revisionId,
        expectedCurrentRevisionId: input.expectedCurrentRevisionId,
        releaseOciDigest: input.ociDigest,
        imageIds: async (references) => Object.fromEntries(Object.keys(references).map((id) => [id, imageId])),
      });
    },
    setInventoryProcess(value: typeof inventoryProcess) {
      inventoryProcess = value;
    },
    setImagePullProcess(value:typeof imagePullProcess) {imagePullProcess=value;},
    setImageIdentity(reference:string,value:string) {imageIdentities.set(reference,value);},
    setRegistryDown(value:boolean) {registryDown=value;},
    setUnpulledImages(references:readonly string[]) {for(const reference of references)unpulledImages.add(reference);},
    setRows(value: typeof rows) {
      rows = value;
    },
    setServiceState(serviceId:string,state:string) {
      const service=rows.find(value=>value.Labels["com.docker.compose.service"]===serviceId);
      if(!service)throw Error("Named Docker fixture service unavailable");
      service.State=state;
    },
    setRuntimeInspections(value: typeof runtimeInspections) {
      // Real Docker inspect includes these fields. Historical fixture services
      // declare no limits; explicitly supplied resource observations win.
      for(const row of Object.values(value)) if(row && typeof row==="object" && !Object.hasOwn(row,"HostConfig")) Object.assign(row,{HostConfig:{Memory:0,NanoCpus:0}});
      runtimeInspections = value;
    },
    setRuntimeSecretBytes(value: typeof runtimeSecretBytes) { runtimeSecretBytes = value; },
    setRawListing(value: string) {
      rawListing = value;
    },
    setMalformedInspect() {
      malformedInspect = true;
    },
  };
}
