/** The services Compose may create for a fixed creation command. Selection and
 * data producers are deliberately separate from actual depends_on edges. */
import { COMPONENT_ID_PATTERN } from "../component-id";
import type { LoadedService } from "./types";

const id = COMPONENT_ID_PATTERN;
const unavailable = () => Error("Service creation dependencies unavailable");
function closure(targets: readonly string[], dependencies: ReadonlyMap<string, readonly string[]>) {
  const found = new Set<string>(),
    pending = [...targets];
  for (let index = 0, current = pending[0]; current !== undefined; current = pending[++index]) {
    if (!id.test(current)) throw unavailable();
    if (found.has(current)) continue;
    found.add(current);
    if (found.size > 256) throw unavailable();
    const next = dependencies.get(current);
    if (!next) throw unavailable();
    for (const dependency of next) if (!found.has(dependency)) pending.push(dependency);
    if (pending.length > 65536) throw unavailable();
  }
  return [...found].sort();
}
export function serviceCreationDependencyIds(
  services: readonly LoadedService[],
  targets: readonly string[],
) {
  if (
    services.length > 256 ||
    new Set(services.map((service) => service.manifest.id)).size !== services.length
  )
    throw unavailable();
  return closure(
    targets,
    new Map(
      services.map((service) => [
        service.manifest.id,
        (service.manifest.container.dependsOn ?? []).map((dependency) => dependency.service),
      ]),
    ),
  );
}
export function composeCreationDependencyIds(config: unknown, targets: readonly string[]) {
  const values = (config as { services?: unknown } | null)?.services;
  if (
    !values ||
    typeof values !== "object" ||
    Array.isArray(values) ||
    Object.keys(values).length > 256
  )
    throw unavailable();
  const dependencies = new Map<string, readonly string[]>();
  for (const [service, value] of Object.entries(values)) {
    if (!id.test(service) || !value || typeof value !== "object" || Array.isArray(value))
      throw unavailable();
    const raw = (value as { depends_on?: unknown }).depends_on;
    const next =
      raw === undefined
        ? []
        : Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object"
            ? Object.keys(raw)
            : null;
    if (
      !next ||
      next.length > 256 ||
      next.some((dependency) => typeof dependency !== "string" || !id.test(dependency))
    )
      throw unavailable();
    dependencies.set(service, next as string[]);
  }
  return closure(targets, dependencies);
}
/**
 * The direct dependencies of `targets` outside them, by the condition Compose
 * waits for before it starts a target: `healthy` ones must report healthy,
 * `started` ones only have to be started. A dependency one target needs
 * healthy is healthy. Compose applies the conditions between dependencies
 * itself when it starts them.
 */
export function composeDependencyConditions(config: unknown, targets: readonly string[]) {
  // Validates the configuration and that every dependency exists.
  composeCreationDependencyIds(config, targets);
  const values = (config as { services: Record<string, { depends_on?: unknown }> }).services;
  const healthy = new Set<string>(),
    started = new Set<string>();
  for (const target of targets) {
    const raw = values[target]?.depends_on;
    const entries: [string, unknown][] =
      raw === undefined
        ? []
        : Array.isArray(raw)
          ? raw.map((service: string) => [service, undefined])
          : Object.entries(raw as Record<string, unknown>);
    for (const [service, value] of entries) {
      if (targets.includes(service)) continue;
      const condition =
        value && typeof value === "object" && "condition" in value
          ? value.condition
          : "service_started";
      if (condition === "service_healthy") healthy.add(service);
      else if (condition === "service_started") started.add(service);
      else throw unavailable();
    }
  }
  for (const service of healthy) started.delete(service);
  return { healthy: [...healthy].sort(), started: [...started].sort() };
}
/**
 * How long a start may wait for dependencies to become healthy, in Compose's
 * whole seconds: half of what remains of the command's budget, so the wait
 * ends with a reported failure and leaves the rest for the target itself.
 */
export function composeDependencyWaitSeconds(remainingMs: number) {
  return Math.max(1, Math.floor(remainingMs / 2000));
}
