/** A release maintenance over a stand-in host: the real records, lease store
 * and launcher, with Docker, data-manager and the generations faked. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFixedConfigurationMaintenancePlan,
  type ControlInstallation,
  closeControlInstallation,
  controlChildOperationKey,
  localLeases,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  executionFingerprint,
  opsOperationFingerprint,
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_MAINTENANCE_BUDGET_MS,
  type ReleaseOutcome,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { installationState } from "../../../../packages/core/src/build-artifacts/private-records";
import { releaseProvenance } from "../../../../packages/core/src/services/__fixtures__/release-provenance";
import {
  canonicalReleaseManifest,
  parseReleaseManifest,
  RELEASE_IMAGE_NAMES,
} from "../../../../packages/core/src/services/release-manifest";
import {
  ConfigurationMaintenance,
  createMaintenance,
  type MaintenanceAdapters,
  MaintenanceFenceRefused,
  MaintenanceSettlementRefused,
  type MaintenanceFile,
} from "../maintenance";
import {
  createReleaseMaintenanceAdapters,
  type ReleaseMaintenanceDeps,
} from "../release-launcher";

export const maintenanceId = "31111111-1111-4111-8111-111111111111";
const candidateId = "32222222-2222-4222-8222-222222222222";
export const apiJobId = "33333333-3333-4333-8333-333333333333";
/** The generation the update starts from, and the one the helper commits. */
export const fromRevision = `cfg1_${"0".repeat(43)}`;
export const helperRevision = `cfg1_${"1".repeat(43)}`;
const candidateRevision = `cfg1_${"c".repeat(43)}`;
export const agentImageId = `sha256:${"a".repeat(64)}`;
export const candidateAgentImageId = `sha256:${"b".repeat(64)}`;

function releaseSnapshot() {
  const manifest = parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: "1.1.0",
      images: Object.fromEntries(
        RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${"3".repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
    }),
  );
  const canonicalManifest = canonicalReleaseManifest(manifest);
  return {
    version: 1 as const,
    releaseId: manifest.release,
    manifestDigest: createHash("sha256").update(canonicalManifest).digest("hex"),
    canonicalManifest,
    imagePrefix: "ghcr.io/openmapx",
    serviceImages: {
      api: manifest.images.api,
      web: manifest.images.web,
      "data-manager": manifest.images["data-manager"],
      "ops-agent": manifest.images["ops-agent"],
      "transitous-runner": manifest.images["transitous-runner"],
    },
    downloads: {
      version: 1 as const,
      platform: "linux/amd64" as const,
      declaredBytes: 5 * 512,
      images: RELEASE_IMAGE_NAMES.map((image) => ({
        image,
        reference: manifest.images[image],
        platformManifestDigest: `sha256:${"4".repeat(64)}`,
        configDigest: `sha256:${"5".repeat(64)}`,
        declaredBytes: 512,
      })),
    },
  };
}

/** The plan of a release maintenance admitted at `now` for 26 hours. */
function releasePlan(now: number) {
  const deadlineAt = now + RELEASE_MAINTENANCE_BUDGET_MS,
    root = createControlRootOperationKey({ notAfter: deadlineAt, nonce: Buffer.alloc(16, 7) });
  const parent = {
    issuer: "api" as const,
    apiJobId,
    apiOwnerVersion: 1,
    operationKey: "opk1_originalApiParent0001",
    fingerprint: "a".repeat(64),
    deadlineAt: deadlineAt + 3_600_000,
    attemptId: "34444444-4444-4444-8444-444444444444",
    assertionDigest: "b".repeat(64),
  };
  const apply = {
    kind: "stack.render" as const,
    maintenanceId,
    candidateId,
    revisionId: candidateRevision,
    payloadDigest: "d".repeat(64),
    expectedCurrentRevisionId: fromRevision,
    expectedSourceRevision: "35555555-5555-4555-8555-555555555555",
    coordinatorMode: "require-running" as const,
  };
  const operation = {
    kind: "configurationMaintenance.prepare" as const,
    maintenanceId,
    candidateId,
    applyOperationKey: controlChildOperationKey(root, "configuration-commit", 0),
    applyOperationFingerprint: opsOperationFingerprint(apply),
    revisionId: candidateRevision,
    expectedCurrentRevisionId: fromRevision,
    expectedSourceRevision: apply.expectedSourceRevision,
    coordinatorMode: apply.coordinatorMode,
    followUp: "platform-apply" as const,
  };
  const operationFingerprint = opsOperationFingerprint(operation);
  return buildFixedConfigurationMaintenancePlan({
    prepare: {
      executor: "ops-agent",
      principal: "api",
      executionId: "job1_originalPrepare0001",
      operationKey: root,
      deadlineAt,
      operationFingerprint,
      fingerprint: executionFingerprint({
        kind: operation.kind,
        operationFingerprint,
        deadlineAt,
        parent,
      }),
    },
    operation,
    apiParent: parent,
    candidateRecordDigest: "c".repeat(64),
    sourceAuthorityRevision: "registry-v1",
    previewDigest: "d".repeat(64),
    serviceIds: ["api", "data-manager", "martin", "ops-agent", "web"],
    recreateServiceIds: [],
    hardlinkPlan: { prune: true, plan: [] },
    release: releaseSnapshot(),
  });
}

const container = (serviceId: string, imageId: string) => ({
  serviceId,
  containerId: createHash("sha256").update(serviceId).digest("hex"),
  state: "running" as const,
  provenance: {
    project: "openmapx",
    composeWorkingDirectory: "/srv/openmapx",
    composeConfigFiles: ["/srv/openmapx/docker-compose.yml"],
    imageId,
  },
});

/** Docker as the launcher sees it: helper containers by attempt, and every call made. */
class FakeDocker {
  readonly calls: string[][] = [];
  label = "1";
  failRun = false;
  /** Called as `docker run` is, with the attempt it runs, before it starts anything. */
  onRun: ((attemptId: string) => void) | undefined;
  readonly containers = new Map<string, { id: string; state: string }>();
  /** Image references not on the host until pulled. */
  readonly missingImages = new Set<string>();
  /** References whose pull fails. */
  readonly unpullable = new Set<string>();
  private next = 0;

  run = async (args: readonly string[]): Promise<string> => {
    this.calls.push([...args]);
    const value = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    if (args[0] === "image" && args[1] === "inspect" && value("--format") === "{{.Id}}") {
      if (this.missingImages.has(args.at(-1) ?? "")) throw Error("No such image");
      return `sha256:${createHash("sha256")
        .update(args.at(-1) ?? "")
        .digest("hex")}\n`;
    }
    if (args[0] === "image" && args[1] === "inspect") return `${this.label}\n`;
    if (args[0] === "info") return "linux/x86_64\n";
    if (args[0] === "image" && args[1] === "pull") {
      const reference = args.at(-1) ?? "";
      if (this.unpullable.has(reference)) throw Error("manifest unknown");
      this.missingImages.delete(reference);
      return "";
    }
    if (args[0] === "run") {
      const attemptId = value("--label").split("=")[1] ?? "";
      this.onRun?.(attemptId);
      if (this.failRun) throw Error("docker run failed");
      const id = createHash("sha256").update(`helper-${this.next++}`).digest("hex");
      this.containers.set(attemptId, { id, state: "running" });
      return `${id}\n`;
    }
    if (args[0] === "container" && args[1] === "ls") {
      const filter = args.find((arg) => arg.startsWith(`label=${RELEASE_HELPER_CONTAINER_LABEL}=`));
      const found = this.containers.get(filter?.split("=")[2] ?? "");
      return found ? `${found.id} ${found.state}\n` : "";
    }
    const named = (name: string | undefined) =>
      name?.slice("openmapx-release-helper-".length) ?? "";
    if (args[0] === "stop") {
      const found = this.containers.get(named(args.at(-1)));
      if (found) found.state = "exited";
      return "";
    }
    if (args[0] === "rm") {
      this.containers.delete(named(args.at(-1)));
      return "";
    }
    throw Error(`Unexpected Docker call: ${args.join(" ")}`);
  };

  /** Whether `docker run` was called. */
  ran(): boolean {
    return this.calls.some((call) => call[0] === "run");
  }

  /** The references pulled, in order. */
  pulls(): string[] {
    return this.calls
      .filter((call) => call[0] === "image" && call[1] === "pull")
      .map((call) => call.at(-1) ?? "");
  }

  /** The attempt ids of helper containers that count as running. */
  runningAttempts(): string[] {
    return [...this.containers]
      .filter(([, container]) => services.releaseHelperContainerRunning(container.state))
      .map(([attemptId]) => attemptId);
  }
}

export interface ReleaseHost {
  root: string;
  infraDir: string;
  installation: ControlInstallation;
  leases: NonNullable<ReturnType<typeof localLeases>>;
  docker: FakeDocker;
  clock: { now: number };
  generation: { current: string; plans: Record<string, unknown> };
  order: string[];
  deps: ReleaseMaintenanceDeps;
  adapters: MaintenanceAdapters;
  maintenance: ConfigurationMaintenance;
  file: MaintenanceFile;
  leaseId: string;
  /** Data-manager does not answer this many settlements, or refuses for good. */
  dataManager: { silent: number; refuse: boolean };
  backups: Record<string, Record<string, string>>;
  links: { fail: boolean; calls: { revisionId: string; leaseId: string }[] };
  updateId(): string;
  /** The newest attempt's helper wrote `progress` and exited. */
  helperExits(progress: {
    outcome: ReleaseOutcome | null;
    phase?: string;
    committedRevisionId?: string | null;
    failedService?: string | null;
  }): void;
  close(): void;
}

/** A release maintenance admitted and prepared on a stand-in host, ready to apply. */
export async function releaseHost(options: { refuseFence?: boolean } = {}): Promise<ReleaseHost> {
  const root = mkdtempSync(join(tmpdir(), "omx-release-maintenance-"));
  const infraDir = join(root, "infra", "docker");
  mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
  provisionControlDirectories(infraDir);
  const installation = openControlInstallation({ infraDir, role: "ops-agent" });
  const leases = localLeases(installationState(installation).leases);
  if (!leases) throw Error("The agent's lease store is not local");
  const docker = new FakeDocker();
  const clock = { now: Date.now() };
  const generation = { current: fromRevision, plans: { [fromRevision]: [], [helperRevision]: [] } as Record<string, unknown> };
  const order: string[] = [];
  const dataManager = { silent: 0, refuse: false };
  const backups: Record<string, Record<string, string>> = {};
  const links = { fail: false, calls: [] as { revisionId: string; leaseId: string }[] };
  const plan = releasePlan(clock.now);
  const lease = await leases.acquire({
    owner: plan.prepare,
    ownerKind: "configurationMaintenance.prepare",
    targets: plan.serviceIds,
  });
  const file = createMaintenance(installation, {
    plan,
    originalContainers: [
      container("data-manager", `sha256:${"d".repeat(64)}`),
      container("ops-agent", agentImageId),
    ],
    apiJobId,
    leaseId: lease.leaseId,
    now: new Date(clock.now),
  });
  const deps: ReleaseMaintenanceDeps = {
    infraDir,
    rootDir: root,
    runDocker: docker.run,
    leases,
    launchFacts: async () => ({
      user: "1000:1000",
      groups: ["999"],
      dockerSocketSource: "/var/run/docker.sock",
      rootMounts: [{ source: root, target: root, readOnly: false }],
    }),
    otherActiveOperations: () => 0,
    now: () => clock.now,
    sleep: (ms) =>
      new Promise((resolve) => {
        clock.now += ms;
        setTimeout(resolve, 1);
      }),
    currentRevisionId: () => generation.current,
    runningRelease: () => ({
      releaseId: "1.0.0",
      manifestDigest: `sha256:${"9".repeat(64)}`,
      ociDigest: null,
      revisionId: fromRevision,
    }),
    hardlinkPlan: (revisionId) => generation.plans[revisionId] ?? null,
    helperImageId: async () => candidateAgentImageId,
    readBackupLabels: (backupId) => backups[backupId] ?? null,
    async applyLinks({ file: applied, revisionId }) {
      order.push("applyAgentGenerationLinks");
      links.calls.push({ revisionId, leaseId: applied.record.leaseId });
      if (links.fail) throw Error("data-manager refused the links");
    },
  };
  const fenceReceipt = (state: "prepared" | "settled", sequence: number) => ({
    maintenanceId,
    candidateId,
    ownerPrepare: plan.prepare,
    planDigest: plan.planDigest,
    revisionId: plan.operation.revisionId,
    hardlinkPlanDigest: null,
    fenceId: "36666666-6666-4666-8666-666666666666",
    sequence,
    state,
  });
  const adapters: MaintenanceAdapters = {
    now: () => new Date(clock.now),
    async prepareFence() {
      if (options.refuseFence) throw new MaintenanceFenceRefused();
      return fenceReceipt("prepared", 0);
    },
    fenceDelegated: async () => true,
    async settleFence(_file, outcome) {
      if (dataManager.refuse) throw new MaintenanceSettlementRefused(Error("409"));
      if (dataManager.silent > 0) {
        dataManager.silent -= 1;
        throw Error("data-manager did not answer");
      }
      order.push(`fence_settled:${outcome}`);
      return fenceReceipt("settled", 1);
    },
    runStep: async () => {
      throw Error("A release maintenance runs no agent step");
    },
    launchHelper: async () => {
      throw Error("A release maintenance launches no configuration helper");
    },
    findHelper: async () => null,
    removeHelper: async () => {},
    helperAdopted: () => false,
    settleHandoff: async () => {},
    async cancelLease(current) {
      const held = leases.readSync(current.record.leaseId);
      if (!held) return;
      await leases.cancel({ leaseId: held.leaseId, key: null });
      for (const child of held.children)
        if (child.state === "held") await leases.cancel({ leaseId: held.leaseId, key: child.key });
    },
    leaseHeld: (current) => leases.readSync(current.record.leaseId) !== undefined,
    async releaseLease(current) {
      if (!leases.readSync(current.record.leaseId)) return;
      await leases.settle({
        leaseId: current.record.leaseId,
        key: null,
        settlement: {
          identity: current.plan.prepare,
          outcome: "committed",
          publication: "committed",
          terminalReceiptDigest: "e".repeat(64),
        },
      });
      await leases.release({ leaseId: current.record.leaseId });
      order.push("release_lease");
    },
    release: createReleaseMaintenanceAdapters(deps),
  };
  const maintenance = new ConfigurationMaintenance(installation, adapters);
  await maintenance.prepare(maintenanceId, AbortSignal.timeout(5000));
  const updateId = () => {
    const update = services.listReleaseUpdates(infraDir)[0];
    if (!update) throw Error("No update was written");
    return update.updateId;
  };
  return {
    root,
    infraDir,
    installation,
    leases,
    docker,
    clock,
    generation,
    order,
    deps,
    adapters,
    maintenance,
    file,
    leaseId: lease.leaseId,
    dataManager,
    backups,
    links,
    updateId,
    helperExits(progress) {
      const id = updateId();
      const attempt = services.newestReleaseAttempt(infraDir, id);
      if (!attempt) throw Error("No attempt was written");
      if (progress.committedRevisionId) generation.current = progress.committedRevisionId;
      services.writeReleaseRecordAtomically(
        join(services.releaseUpdateDirectory(infraDir, id), "progress.json"),
        {
          version: 1,
          updateId: id,
          attemptId: attempt.attemptId,
          outcome: progress.outcome,
          phase: progress.phase ?? progress.outcome ?? "replacing",
          fingerprintBefore: null,
          committedRevisionId: progress.committedRevisionId ?? null,
          failedService: progress.failedService ?? null,
          message: null,
          services: [],
          updatedAt: new Date(clock.now).toISOString(),
        },
      );
      const helper = docker.containers.get(attempt.attemptId);
      if (helper) helper.state = "exited";
    },
    close() {
      closeControlInstallation(installation);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
