/**
 * The helper's `progress.json`, rewritten atomically at every phase and every
 * change of a service's phase, so an agent that comes up after the helper
 * stopped sees how far it got.
 */
import { join } from "node:path";
import type { ReleaseAttemptRecord, ReleaseProgress } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import type { HelperClock } from "./attempt";
import { helperDocker, inspectListedContainers } from "./render";

type ProgressService = ReleaseProgress["services"][number];
type Observation = Pick<
  ProgressService,
  "imageId" | "containerId" | "generation" | "state" | "health"
>;

const CONTAINER_ID = /^[a-f0-9]{64}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const REVISION_ID = /^cfg1_[A-Za-z0-9_-]{43}$/;
const CONTAINER_WORD = /^[a-z][a-z_-]{0,15}$/;
// `.Id` exists only in the container's raw JSON, so Docker runs this template
// there, where a missing key fails the whole inspect. `State.Health` is absent
// for a container without a healthcheck: `index` reads it without failing.
const SERVICE_FORMAT =
  '{"id":{{json .Id}},"image":{{json .Image}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"oneoff":{{json (index .Config.Labels "com.docker.compose.oneoff")}},"configFiles":{{json (index .Config.Labels "com.docker.compose.project.config_files")}},"state":{{json .State.Status}},"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}';
const UNOBSERVED: Observation = {
  imageId: null,
  containerId: null,
  generation: null,
  state: null,
  health: null,
};

const valid = (value: unknown, pattern: RegExp): string | null =>
  typeof value === "string" && pattern.test(value) ? value : null;

/** The generation whose Compose file created a container: `…/generations/<revision>/…`. */
function generationOf(configFiles: unknown): string | null {
  if (typeof configFiles !== "string") return null;
  const match = /(?:^|[/,])generations\/([^/,]+)\//.exec(configFiles);
  return valid(match?.[1], REVISION_ID);
}

export class ProgressWriter {
  private progress: ReleaseProgress;
  private readonly path: string;

  /**
   * `from` is the progress of the attempt this one continues: its
   * fingerprint, commit, failed service and service phases carry over, so
   * this attempt's first record does not erase them. `phase` is the phase
   * this attempt's records carry until it records its own.
   */
  constructor(
    infraDir: string,
    attempt: ReleaseAttemptRecord,
    private readonly clock: HelperClock,
    from?: Readonly<ReleaseProgress> | null,
    phase = "started",
  ) {
    this.path = join(
      coreServices.releaseUpdateDirectory(infraDir, attempt.updateId),
      "progress.json",
    );
    this.progress = {
      version: attempt.version,
      updateId: attempt.updateId,
      attemptId: attempt.attemptId,
      outcome: null,
      phase,
      fingerprintBefore: from?.fingerprintBefore
        ? {
            newestMigrationAt: from.fingerprintBefore.newestMigrationAt,
            extensionMigrations: { ...from.fingerprintBefore.extensionMigrations },
          }
        : null,
      committedRevisionId: from?.committedRevisionId ?? null,
      failedService: from?.failedService ?? null,
      message: null,
      services: from ? from.services.map((service) => ({ ...service })) : [],
      updatedAt: new Date(clock.now()).toISOString(),
    };
  }

  get current(): Readonly<ReleaseProgress> {
    return this.progress;
  }

  record(change: Partial<ReleaseProgress>): void {
    const next: ReleaseProgress = {
      ...this.progress,
      ...change,
      updatedAt: new Date(this.clock.now()).toISOString(),
    };
    coreServices.writeReleaseRecordAtomically(this.path, next);
    this.progress = next;
  }

  /** Records one service's phase, and its image id when known. */
  recordService(id: string, phase: string, imageId?: string | null): void {
    const existing = this.progress.services.find((service) => service.id === id);
    const entry = { ...existing, id, phase, imageId: imageId ?? existing?.imageId ?? null };
    this.record({
      services: existing
        ? this.progress.services.map((service) => (service.id === id ? entry : service))
        : [...this.progress.services, entry],
    });
  }

  /**
   * Observes each service's container, as the final record before an
   * outcome: its id, the image it runs, the generation that created it, its
   * state and health, all null when it has no container. A service not
   * recorded before is recorded in phase `observed`.
   */
  async observeServices(ids: readonly string[]): Promise<void> {
    const listed = (
      await helperDocker([
        "container",
        "ls",
        "--all",
        "--no-trunc",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`,
      ])
    )
      .split(/\s+/)
      .filter(Boolean);
    if (listed.some((id) => !CONTAINER_ID.test(id))) throw Error("Unreadable container list");
    const observations = new Map<string, Observation>();
    for (const line of await inspectListedContainers(listed, SERVICE_FORMAT)) {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (typeof value.service !== "string" || value.oneoff === "True") continue;
      observations.set(value.service, {
        imageId: valid(value.image, IMAGE_ID),
        containerId: valid(value.id, CONTAINER_ID),
        generation: generationOf(value.configFiles),
        state: valid(value.state, CONTAINER_WORD),
        health: valid(value.health, CONTAINER_WORD),
      });
    }
    const services = [...this.progress.services];
    for (const id of ids) {
      const observation = observations.get(id) ?? UNOBSERVED;
      const index = services.findIndex((service) => service.id === id);
      const existing = services[index];
      if (existing) services[index] = { ...existing, ...observation };
      else services.push({ id, phase: "observed", ...observation });
    }
    this.record({ services });
  }
}
