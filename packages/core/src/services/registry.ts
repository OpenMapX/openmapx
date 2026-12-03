import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentStatePaths } from "./agent-state";
import {
  CommunityServiceRecordsError,
  communityRecordFileName,
  loadRecordedCommunityState,
} from "./community-repository-records";
import { embeddedBuiltInServiceManifests } from "./embedded-built-in-services";
import { validateServiceManifest } from "./manifest-schema";
import { readBuiltInServices } from "./release-authority-inventory";
import type { LoadedService, ServiceManifest } from "./types";

export interface ServiceRegistryOptions {
  rootDir: string;
  servicesDir?: string;
  /**
   * Built-in services supplied by the caller instead of scanning
   * `servicesDir`. Code running from the ops-agent's runtime bundle (the agent
   * and the fixed CLI it runs) defaults to the release's embedded manifests,
   * so the checkout's `services/*` never decide which built-ins exist or what
   * they run.
   */
  builtInServices?: readonly LoadedService[];
  /**
   * Community services supplied by the caller instead of reading the agent's
   * repository records. The API container has no host checkout, so it reads
   * them from the operations agent, which owns the community store. Each
   * must already have passed the community manifest rules.
   */
  communityServices?: readonly LoadedService[];
  enabledIds?: Set<string>;
  warnings?: string[];
}

export class ServiceRegistry {
  private services: LoadedService[] = [];
  private retired: ReadonlySet<string> = new Set();
  private opts: ServiceRegistryOptions;

  constructor(opts: ServiceRegistryOptions) {
    this.opts = opts;
  }

  async load(): Promise<void> {
    this.services = [];
    this.retired = new Set();
    const servicesDir = this.opts.servicesDir ?? join(this.opts.rootDir, "services");
    const warnings = this.opts.warnings ?? [];

    const builtInServices = this.opts.builtInServices ?? this.embeddedBuiltInServices();
    if (builtInServices) {
      for (const service of builtInServices) this.addBuiltInService(service, warnings);
    } else if (existsSync(servicesDir)) {
      this.scanBuiltInDir(servicesDir, warnings);
    }
    if (this.opts.communityServices) {
      for (const service of this.opts.communityServices)
        this.addCommunityService(service, warnings);
    } else {
      this.loadRecordedCommunityServices(warnings);
    }
  }

  /**
   * Only the community manifests the agent recorded when it installed them,
   * by digest, with the grants the administrator approved; never whatever
   * else sits in its store. The ops-agent bundle (the agent and its fixed
   * CLI) refuses to run on records it cannot trust; a run from a checkout
   * reports them and carries on without community services.
   */
  private loadRecordedCommunityServices(warnings: string[]): void {
    const community = agentStatePaths(join(this.opts.rootDir, "infra", "docker")).community;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(community, { withFileTypes: true });
    } catch {
      // A missing or unreadable store is reported by the record reader.
    }
    const names = new Set(entries.map((entry) => entry.name));
    for (const entry of entries) {
      // Dot-prefixed entries are the agent's staging, backups and records.
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (names.has(communityRecordFileName(entry.name))) continue;
      warnings.push(
        `Community repository ${entry.name} has no record of the operations agent and is not loaded`,
      );
    }
    let recorded: ReturnType<typeof loadRecordedCommunityState>;
    try {
      recorded = loadRecordedCommunityState(this.opts.rootDir);
    } catch (error) {
      if (embeddedBuiltInServiceManifests() || !(error instanceof CommunityServiceRecordsError))
        throw error;
      warnings.push(error.message);
      return;
    }
    for (const { service } of recorded.services) this.addCommunityService(service, warnings);
    this.retired = new Set(recorded.incompatible.flatMap((repository) => repository.serviceIds));
  }

  /**
   * Services of recorded community repositories this release cannot run. A
   * selection or an applied generation may still name them; they are left out
   * rather than refused.
   */
  retiredServiceIds(): ReadonlySet<string> {
    return this.retired;
  }

  private embeddedBuiltInServices(): readonly LoadedService[] | null {
    const source = embeddedBuiltInServiceManifests();
    return source ? readBuiltInServices(this.opts.rootDir, { source }).services : null;
  }

  private addBuiltInService(service: LoadedService, warnings: string[]): void {
    if (this.services.some((existing) => existing.manifest.id === service.manifest.id)) {
      warnings.push(
        `Duplicate service id "${service.manifest.id}" at ${service.directory} — keeping first`,
      );
      return;
    }
    this.services.push({
      manifest: structuredClone(service.manifest),
      directory: service.directory,
      isBuiltIn: true,
      enabled: this.opts.enabledIds ? this.opts.enabledIds.has(service.manifest.id) : true,
    });
  }

  /** Why a service with this ID cannot be added, or null when the ID is free. */
  private duplicateWarning(id: string, directory: string, isBuiltIn: boolean): string | null {
    const existing = this.services.find((candidate) => candidate.manifest.id === id);
    if (!existing) return null;
    return existing.isBuiltIn && !isBuiltIn
      ? `Community service "${id}" at ${directory} is not loaded: its ID belongs to a built-in service`
      : `Duplicate service id "${id}" at ${directory} — keeping first`;
  }

  private addCommunityService(service: LoadedService, warnings: string[]): void {
    const duplicate = this.duplicateWarning(service.manifest.id, service.directory, false);
    if (duplicate) {
      warnings.push(duplicate);
      return;
    }
    this.services.push({
      manifest: service.manifest,
      directory: service.directory,
      isBuiltIn: false,
      enabled: this.opts.enabledIds ? this.opts.enabledIds.has(service.manifest.id) : true,
      ...(service.extension
        ? {
            extension: {
              id: service.extension.id,
              approvedGrants: [...service.extension.approvedGrants],
            },
          }
        : {}),
    });
  }

  private scanBuiltInDir(dir: string, warnings: string[]): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      this.tryLoadManifest(join(dir, entry.name), warnings);
    }
  }

  private tryLoadManifest(directory: string, warnings: string[]): void {
    const manifestPath = join(directory, "service.json");
    if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) return;

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
    } catch (err) {
      warnings.push(`Failed to parse ${manifestPath}: ${(err as Error).message}`);
      return;
    }

    const validation = validateServiceManifest(raw, { firstParty: true });
    if (!validation.valid) {
      warnings.push(`Invalid manifest ${manifestPath}: ${validation.errors.join("; ")}`);
      return;
    }

    const manifest = raw as ServiceManifest;
    const duplicate = this.duplicateWarning(manifest.id, directory, true);
    if (duplicate) {
      warnings.push(duplicate);
      return;
    }

    const enabled = this.opts.enabledIds ? this.opts.enabledIds.has(manifest.id) : true;
    this.services.push({
      manifest,
      directory: resolve(directory),
      isBuiltIn: true,
      enabled,
    });
  }

  list(): LoadedService[] {
    return [...this.services];
  }

  enabled(): LoadedService[] {
    return this.services.filter((s) => s.enabled);
  }

  applyEnabledIds(enabledIds: Set<string>): void {
    for (const svc of this.services) {
      svc.enabled = enabledIds.has(svc.manifest.id);
    }
  }

  get(id: string): LoadedService | undefined {
    return this.services.find((s) => s.manifest.id === id);
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const svc = this.services.find((s) => s.manifest.id === id);
    if (!svc) return false;
    svc.enabled = enabled;
    return true;
  }
}
