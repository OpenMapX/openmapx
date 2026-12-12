/** Checks the containers a configuration maintenance replaced against the
 * generation it committed. Only execFile is an external-I/O seam. */
import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { canonicalJson } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  maintenanceDockerComposeSchema as compose,
  maintenanceDockerContainerSchema as container,
} from "../../../packages/core/src/build-artifacts/configuration-maintenance-docker-records";
import { inspectConfigurationReleaseImages } from "./configuration-release-images";
import { verifyConfigurationRuntimeResources } from "./configuration-resource-inspection";
import type { DockerRuntimeOptions } from "./docker-runtime";
import type { MaintenanceFile } from "./maintenance";
import type { OwnedServiceSnapshot } from "./owned-services";

/** How long the helper waits for one recreated service's healthcheck. */
const APPLIED_HEALTH_WAIT_MS = 300_000;

/** Waits while Docker reports a recreated container's healthcheck as
 * `starting`, until it passes or fails, or until the wait or the helper's
 * deadline ends. It decides nothing: the readiness check that follows still
 * refuses a container that is not healthy, as before. */
export async function awaitAppliedContainerHealth(options: {
  containerId: string;
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
  signal: AbortSignal;
  deadlineAt: number;
  pollMs?: number;
}) {
  const until = Math.min(options.deadlineAt, Date.now() + APPLIED_HEALTH_WAIT_MS),
    pollMs = options.pollMs ?? 2_000;
  for (;;) {
    options.signal.throwIfAborted();
    const { stdout } = await options.execFile(
      "docker",
      [
        "container",
        "inspect",
        "--format",
        "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
        options.containerId,
      ],
      { signal: options.signal, timeout: 15_000, maxBuffer: 4096 },
    );
    if (stdout.trim() !== "starting" || Date.now() >= until) return;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollMs, Math.max(1, until - Date.now()))),
    );
  }
}

export async function inspectMaintenanceDockerRuntime(options: {
  stack: services.StackPaths;
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
  owner: MaintenanceFile;
  containers: readonly OwnedServiceSnapshot[];
  signal: AbortSignal;
  /** Interim fixed-helper check only; the final producer always checks all targets. */
  handoffTargetId?: string;
}) {
  // The agent and its helper see the checkout through their mounts, and host
  // paths outside it mostly not at all, such as the default Docker
  // configuration directory. Docker records a bind source as Compose gave
  // it, so such a source is compared as written. Inside the checkout every
  // source must resolve.
  const checkout = dirname(dirname(options.stack.infraDir));
  const insideCheckout = (path: string) => {
    const rest = relative(checkout, path);
    return rest === "" || (!isAbsolute(rest) && rest !== ".." && !rest.startsWith(`..${sep}`));
  };
  const bindSource = async (path: string) => {
    try {
      return await realpath(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (insideCheckout(path) || !["ENOENT", "EACCES", "ENOTDIR"].includes(code)) throw error;
      return path;
    }
  };
  const { owner, containers, signal } = options,
    checks = [],
    details = [],
    inspectedRevision =
      owner.record.generation === "not_committed"
        ? owner.plan.operation.expectedCurrentRevisionId
        : owner.plan.operation.revisionId,
    allIds = [
      ...new Set([
        ...owner.plan.steps
          .filter((value) => value.phase === "maintenance-recreate")
          .map((value) => ("serviceId" in value.operation ? value.operation.serviceId : "")),
        ...(owner.plan.handoff?.serviceIds ?? []),
      ]),
    ].sort(),
    ids = options.handoffTargetId ? [options.handoffTargetId] : allIds;
  if (options.handoffTargetId && !owner.plan.handoff?.serviceIds.includes(options.handoffTargetId))
    throw Error("Original handoff target required");
  const run = async (args: string[]) => {
      signal.throwIfAborted();
      const response = await options.execFile("docker", args, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        timeout: 15000,
        maxBuffer: 1024 * 1024,
        ...(args[0] === "compose" ? { env: services.composeEnvironment() } : {}),
      });
      if (Buffer.byteLength(response.stdout) > 1024 * 1024)
        throw Error("Maintenance Docker observation capacity");
      signal.throwIfAborted();
      return response.stdout;
    },
    keyed = (value: string | Buffer) =>
      createHash("sha256")
        .update("openmapx-private-maintenance-runtime-v1\0")
        .update(value)
        .digest("hex");
  // The pins are part of the generation, which is checked before and after.
  if (
    !inspectedRevision ||
    services.currentConfigurationGeneration(options.stack.infraDir) !== inspectedRevision
  )
    throw Error("Original inspected generation changed");
  const readLabelHash = services.composeLabelHashReader(run);
  const args = services.stackComposeArgs(options.stack),
    expected = compose.parse(JSON.parse(await run([...args, "config", "--format", "json"])));
  for (const id of ids) {
    const current = containers.filter((value) => value.serviceId === id),
      original = owner.originalContainers.filter((value) => value.serviceId === id),
      spec = expected.services[id];
    const [owned] = current,
      [originalContainer] = original;
    if (
      !spec ||
      current.length !== 1 ||
      original.length !== 1 ||
      !owned ||
      !originalContainer ||
      owned.state !== "running"
    )
      throw Error("Original applied container expectation unavailable");
    const frozenImage =
        id === "data-manager" && owner.record.generation === "committed"
          ? owner.plan.coordinatorImage
          : undefined,
      release = owner.record.generation === "committed" ? owner.plan.release : undefined,
      releaseReference = release?.serviceImages[id as keyof typeof release.serviceImages],
      download = release?.downloads.images.find((value) => value.reference === releaseReference),
      releaseImage =
        release && download
          ? (
              await inspectConfigurationReleaseImages({
                downloads: release.downloads,
                image: download.image,
                execFile: options.execFile,
                signal,
              })
            )[0]
          : undefined,
      // A committed generation records the image its containers run.
      recorded =
        owner.record.generation === "committed"
          ? services.readGenerationImageIds(options.stack.infraDir, inspectedRevision)[id]
          : undefined,
      expectedImageId =
        recorded ??
        releaseImage?.imageId ??
        frozenImage?.imageId ??
        originalContainer.provenance.imageId;
    if (
      (frozenImage && spec.image !== frozenImage.imageReference) ||
      (release && (!download || !releaseImage || spec.image !== releaseReference))
    )
      throw Error("Frozen release/coordinator image reference changed");
    const observed = container.parse(
        JSON.parse(
          (await run(["container", "inspect", "--format", "{{json .}}", owned.containerId])).trim(),
        ),
      ),
      actualConfigHash = await readLabelHash(observed.Config.Labels);
    if (!actualConfigHash) throw Error("Original applied Compose hash unavailable");
    const hashLine = (await run([...args, "config", "--hash", id])).trim().split(/\s+/),
      hash = hashLine.at(-1);
    if (
      hashLine.length !== 2 ||
      hashLine[0] !== id ||
      !hash ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      observed.Id !== owned.containerId ||
      actualConfigHash !== hash ||
      observed.Config.Image !== spec.image
    )
      throw Error("Original applied runtime configuration differs");
    const actualEnv = Object.fromEntries(
        observed.Config.Env.map((value) => {
          const separator = value.indexOf("=");
          if (separator < 1) throw Error("Malformed runtime environment");
          return [value.slice(0, separator), value.slice(separator + 1)];
        }),
      ),
      expectedEnv = Object.fromEntries(
        Object.entries(spec.environment).map(([key, value]) => [
          key,
          value === null ? "" : String(value),
        ]),
      );
    if (Object.keys(expectedEnv).some((key) => actualEnv[key] !== expectedEnv[key]))
      throw Error("Original applied runtime environment differs");
    const resources = verifyConfigurationRuntimeResources(spec, observed);
    checks.push({
      serviceId: id,
      ordinal: null,
      check: "configuration",
      expectedRevisionId: inspectedRevision,
      expectedImageId,
    });
    details.push({
      containerId: owned.containerId,
      expectedConfigHash: hash,
      actualConfigHash,
      resources,
      expectedEnvironmentDigest: keyed(canonicalJson(expectedEnv)),
      actualEnvironmentDigest: keyed(
        canonicalJson(
          Object.fromEntries(Object.keys(expectedEnv).map((key) => [key, actualEnv[key]])),
        ),
      ),
    });
    if (observed.Image !== expectedImageId || observed.Image !== owned.provenance.imageId)
      throw Error("Original applied image differs");
    checks.push({
      serviceId: id,
      ordinal: null,
      check: "image",
      expectedRevisionId: inspectedRevision,
      expectedImageId,
    });
    details.push({
      containerId: owned.containerId,
      imageId: observed.Image,
      expectedImageId,
      ...(releaseImage && download
        ? {
            releaseReference: releaseImage.reference,
            releasePlatformManifestDigest: download.platformManifestDigest,
          }
        : {}),
    });
    const mounts = [];
    for (const volume of spec.volumes) {
      const matches = observed.Mounts.filter((value) => value.Destination === volume.target),
        actual = matches[0];
      if (
        matches.length !== 1 ||
        !actual ||
        actual.Type !== volume.type ||
        actual.RW !== !volume.read_only
      )
        throw Error("Original applied mount differs");
      if (
        volume.type === "bind"
          ? !volume.source ||
            !actual.Source ||
            (await bindSource(volume.source)) !== (await bindSource(actual.Source))
          : volume.type === "volume" &&
            (!volume.source ||
              actual.Name !== (expected.volumes[volume.source]?.name ?? volume.source))
      )
        throw Error("Original applied mount source differs");
      mounts.push({
        targetDigest: keyed(volume.target),
        type: actual.Type,
        sourceDigest:
          volume.type === "bind" && volume.source ? keyed(await bindSource(volume.source)) : null,
        nameDigest: actual.Name ? keyed(actual.Name) : null,
        readOnly: !actual.RW,
      });
    }
    const mountedFiles = [
      ...spec.secrets.map((secret) => ({
        path: expected.secrets[secret.source]?.file,
        target: `/run/secrets/${secret.target ?? secret.source}`,
      })),
      ...spec.configs.map((config) => ({
        path: expected.configs[config.source]?.file,
        target: config.target?.startsWith("/")
          ? config.target
          : `/${config.target ?? config.source}`,
      })),
    ];
    for (const { path, target } of mountedFiles) {
      const matches = observed.Mounts.filter((value) => value.Destination === target),
        actual = matches[0];
      if (
        !path ||
        matches.length !== 1 ||
        !actual ||
        actual.Type !== "bind" ||
        actual.RW ||
        !actual.Source ||
        (await realpath(path)) !== (await realpath(actual.Source))
      )
        throw Error("Original applied configuration/secret mount differs");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await file.stat(),
          named = await lstat(path);
        if (
          !before.isFile() ||
          before.nlink !== 1 ||
          before.size > 65536 * 4 ||
          before.dev !== named.dev ||
          before.ino !== named.ino
        )
          throw Error("Original configuration/secret source unavailable");
        const expectedBytes = await file.readFile(),
          encoded = (await run(["container", "exec", observed.Id, "base64", target])).replace(
            /[\r\n]/g,
            "",
          ),
          actualBytes = Buffer.from(encoded, "base64"),
          expectedDigest = keyed(expectedBytes),
          actualDigest = keyed(actualBytes),
          after = await file.stat(),
          latest = await lstat(path);
        if (
          before.dev !== latest.dev ||
          before.ino !== latest.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs ||
          encoded !== actualBytes.toString("base64") ||
          !timingSafeEqual(Buffer.from(expectedDigest, "hex"), Buffer.from(actualDigest, "hex"))
        )
          throw Error("Original runtime configuration/secret content differs");
        mounts.push({
          targetDigest: keyed(target),
          type: actual.Type,
          sourceDigest: keyed(await realpath(path)),
          readOnly: true,
          expectedDigest,
          actualDigest,
        });
      } finally {
        await file.close();
      }
    }
    checks.push({
      serviceId: id,
      ordinal: null,
      check: "mount",
      expectedRevisionId: inspectedRevision,
      expectedImageId,
    });
    // Every mount and mounted-file byte comparison above still runs. Bind
    // their complete canonical evidence without repeating it in the maintenance record.
    details.push({
      containerId: owned.containerId,
      mountCount: mounts.length,
      mountsDigest: keyed(canonicalJson(mounts)),
    });
    if (
      observed.State.Status !== "running" ||
      !observed.State.Running ||
      (observed.State.Health && observed.State.Health.Status !== "healthy") ||
      (spec.healthcheck && !spec.healthcheck.disable && observed.State.Health?.Status !== "healthy")
    )
      throw Error(`Original applied container not ready: ${id}`);
    checks.push({
      serviceId: id,
      ordinal: null,
      check: "readiness",
      expectedRevisionId: inspectedRevision,
      expectedImageId,
    });
    details.push({
      containerId: owned.containerId,
      state: observed.State.Status,
      running: observed.State.Running,
      health: observed.State.Health?.Status ?? null,
    });
  }
  if (services.currentConfigurationGeneration(options.stack.infraDir) !== inspectedRevision)
    throw Error("Original inspected generation changed");
  return { checks, details };
}
