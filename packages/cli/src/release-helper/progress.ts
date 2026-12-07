/**
 * The helper's `progress.json`, rewritten atomically at every phase and every
 * change of a service's phase, so an agent that comes up after the helper
 * stopped sees how far it got.
 */
import { join } from "node:path";
import type { ReleaseAttemptRecord, ReleaseProgress } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { helperClock } from "./attempt";
import { helperDocker } from "./render";

const CONTAINER_ID = /^[a-f0-9]{64}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const SERVICE_FORMAT =
  '{"id":{{json .Id}},"image":{{json .Image}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"oneoff":{{json (index .Config.Labels "com.docker.compose.oneoff")}}}';

export class ProgressWriter {
  private progress: ReleaseProgress;
  private readonly path: string;

  constructor(infraDir: string, attempt: ReleaseAttemptRecord) {
    this.path = join(
      coreServices.releaseUpdateDirectory(infraDir, attempt.updateId),
      "progress.json",
    );
    this.progress = {
      version: attempt.version,
      updateId: attempt.updateId,
      attemptId: attempt.attemptId,
      outcome: null,
      phase: "started",
      fingerprintBefore: null,
      committedRevisionId: null,
      failedService: null,
      message: null,
      services: [],
      updatedAt: new Date(helperClock.now()).toISOString(),
    };
  }

  get current(): Readonly<ReleaseProgress> {
    return this.progress;
  }

  record(change: Partial<ReleaseProgress>): void {
    const next: ReleaseProgress = {
      ...this.progress,
      ...change,
      updatedAt: new Date(helperClock.now()).toISOString(),
    };
    coreServices.writeReleaseRecordAtomically(this.path, next);
    this.progress = next;
  }

  /** Records one service's phase, and its image id when known. */
  recordService(id: string, phase: string, imageId?: string | null): void {
    const existing = this.progress.services.find((service) => service.id === id);
    const entry = { id, phase, imageId: imageId ?? existing?.imageId ?? null };
    this.record({
      services: existing
        ? this.progress.services.map((service) => (service.id === id ? entry : service))
        : [...this.progress.services, entry],
    });
  }

  /**
   * Observes each service's container, as the final record before an
   * outcome: the image it runs, or none when it has no container. A service
   * not recorded before is recorded in phase `observed`.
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
    const images = new Map<string, string | null>();
    if (listed.length > 0)
      for (const line of (
        await helperDocker(["container", "inspect", "--format", SERVICE_FORMAT, ...listed])
      ).split(/\r?\n/)) {
        if (!line.trim()) continue;
        const value = JSON.parse(line) as { image?: unknown; service?: unknown; oneoff?: unknown };
        if (typeof value.service !== "string" || value.oneoff === "True") continue;
        images.set(
          value.service,
          typeof value.image === "string" && IMAGE_ID.test(value.image) ? value.image : null,
        );
      }
    const services = [...this.progress.services];
    for (const id of ids) {
      const imageId = images.get(id) ?? null;
      const index = services.findIndex((service) => service.id === id);
      const existing = services[index];
      if (existing) services[index] = { ...existing, imageId };
      else services.push({ id, phase: "observed", imageId });
    }
    this.record({ services });
  }
}
