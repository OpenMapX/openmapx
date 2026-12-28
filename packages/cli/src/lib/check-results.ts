/**
 * The checks of `openmapx check`, derived from the facts `gatherCheckFacts`
 * reads, and their human table. `check --json` prints the checks as one
 * document, which the operations agent returns from `system.diagnostics`.
 */
import {
  DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH,
  DIAGNOSTIC_CHECKS_MAX,
  type DiagnosticCheck,
  diagnosticCheckSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import type { StorageStatus } from "@openmapx/core/storage";
import { type ProbeResult, type ServiceRow, skippedProbeDetail } from "./check-facts";
import { formatBytes, log, table } from "./output";

export interface CheckFacts {
  /** Why `.env` is not the deployment's alone, which every stack command refuses. */
  envProblem: string | null;
  envPermissionWarning: string | null;
  stateErrors: string[];
  serviceFileReport: Array<{ level: "info" | "warn" | "err"; message: string }>;
  integrationWarnings: string[];
  userProblems: string[];
  rows: ServiceRow[];
  /** The services probed, by service id. */
  probes: ReadonlyMap<string, ProbeResult>;
  storage: StorageStatus | null;
  /** The log driver of each running container, by service id. */
  logDrivers: ReadonlyMap<string, { driver: string; maxSize: string | null }>;
  /** `OPENMAPX_CONTAINER_LOGGING`, trimmed, or null when it is unset or blank. */
  containerLoggingValue: string | null;
}

function bounded(message: string): string {
  return message.length <= DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH
    ? message
    : `${message.slice(0, DIAGNOSTIC_CHECK_MESSAGE_MAX_LENGTH - 1)}…`;
}

function check(
  id: string,
  status: DiagnosticCheck["status"],
  message: string,
  service?: string,
): DiagnosticCheck {
  return {
    id,
    ...(service === undefined ? {} : { service }),
    status,
    message: bounded(message),
  };
}

function serviceHealth(state: string, health: string): DiagnosticCheck["status"] {
  if (state !== "running") return "pass";
  if (health === "" || health === "healthy") return "pass";
  return health === "unhealthy" ? "fail" : "warn";
}

function storageMessage(filesystem: StorageStatus["filesystems"][number]): string {
  const percent =
    filesystem.totalBytes > 0
      ? Math.round((filesystem.freeBytes / filesystem.totalBytes) * 100)
      : 0;
  const inodes = filesystem.freeInodes === null ? "" : `, inodes ${filesystem.freeInodes}`;
  return `${formatBytes(filesystem.freeBytes)} free of ${formatBytes(filesystem.totalBytes)} (${percent} %)${inodes}`;
}

/** Every check, named by an id `system.diagnostics` accepts; messages are cut to 500 characters. */
export function collectChecks(facts: CheckFacts): DiagnosticCheck[] {
  const serviceIdSchema = diagnosticCheckSchema.shape.service.unwrap();
  const checks: DiagnosticCheck[] = [
    facts.envProblem === null
      ? check("env.owner", "pass", "infra/docker/.env is the deployment's alone")
      : check("env.owner", "fail", facts.envProblem),
    facts.envPermissionWarning === null
      ? check("env.mode", "pass", "infra/docker/.env is readable by its owner only")
      : check("env.mode", "warn", facts.envPermissionWarning),
  ];
  const [firstStateError] = facts.stateErrors;
  checks.push(
    firstStateError === undefined
      ? check("deployment.state", "pass", "Nothing stops stack commands")
      : check(
          "deployment.state",
          "fail",
          facts.stateErrors.length === 1
            ? firstStateError
            : `${firstStateError} (${facts.stateErrors.length} problems)`,
        ),
  );
  const fileLevel = facts.serviceFileReport.some((line) => line.level === "err")
    ? "fail"
    : facts.serviceFileReport.some((line) => line.level === "warn")
      ? "warn"
      : "pass";
  checks.push(
    check(
      "service-files",
      fileLevel,
      facts.serviceFileReport.length === 0
        ? "No service file overrides"
        : facts.serviceFileReport.map((line) => line.message).join(" "),
    ),
  );
  checks.push(
    facts.integrationWarnings.length === 0
      ? check("integrations.unloaded", "pass", "Every installed integration is loaded")
      : check("integrations.unloaded", "warn", facts.integrationWarnings.join(" ")),
  );
  checks.push(
    facts.userProblems.length === 0
      ? check("deployment.user", "pass", "The stack runs as the deployment's user")
      : check("deployment.user", "fail", facts.userProblems.join(" ")),
  );

  for (const row of facts.rows) {
    const service = row.Service ?? "";
    // A row without a valid service id names nothing a check can.
    if (!serviceIdSchema.safeParse(service).success) continue;
    const state = (row.State ?? "unknown").toLowerCase();
    const health = (row.Health ?? "").toLowerCase();
    checks.push(
      check(
        `service.state:${service}`,
        state === "running" || row.stoppedReason !== undefined ? "pass" : "fail",
        row.stoppedReason === undefined ? state : `${state} (${row.stoppedReason})`,
        service,
      ),
    );
    checks.push(
      check(
        `service.health:${service}`,
        serviceHealth(state, health),
        state !== "running" ? "not running" : health === "" ? "no health check" : health,
        service,
      ),
    );
    const probe = facts.probes.get(service);
    if (probe)
      checks.push(
        check(
          `service.probe:${service}`,
          probe.status === "ok" ? "pass" : probe.status,
          probe.detail || (probe.status === "ok" ? "ok" : "probe failed"),
          service,
        ),
      );
  }

  for (const filesystem of facts.storage?.filesystems ?? []) {
    const status =
      filesystem.level === "ok" ? "pass" : filesystem.level === "warning" ? "warn" : "fail";
    checks.push(check(`storage:${filesystem.id}`, status, storageMessage(filesystem)));
  }

  checks.push(
    coreServices.isKnownContainerLoggingValue(facts.containerLoggingValue)
      ? check(
          "logging.mode",
          "pass",
          facts.containerLoggingValue === null
            ? "Containers log with the local driver, rotated"
            : `${coreServices.CONTAINER_LOGGING_ENV}=${facts.containerLoggingValue}: Docker's daemon default applies`,
        )
      : check(
          "logging.mode",
          "warn",
          `${coreServices.CONTAINER_LOGGING_ENV}=${facts.containerLoggingValue} is not known to this release; Docker's daemon default applies`,
        ),
  );

  for (const [service, { driver, maxSize }] of facts.logDrivers) {
    if (!serviceIdSchema.safeParse(service).success) continue;
    checks.push(
      driver === "json-file" && maxSize === null
        ? check(
            `logging:${service}`,
            "warn",
            "json-file without max-size: its log grows without bound",
            service,
          )
        : check(
            `logging:${service}`,
            "pass",
            maxSize === null ? driver : `${driver}, max-size ${maxSize}`,
            service,
          ),
    );
  }
  return checks.slice(0, DIAGNOSTIC_CHECKS_MAX);
}

/** 1 exactly when a service check fails. */
export function checkExitCode(checks: readonly DiagnosticCheck[]): 0 | 1 {
  return checks.some((entry) => entry.id.startsWith("service.") && entry.status === "fail") ? 1 : 0;
}

/** The lines the facts read before the stack's containers were listed print. */
export function printFactsBeforeListing(
  facts: Pick<
    CheckFacts,
    | "envProblem"
    | "envPermissionWarning"
    | "stateErrors"
    | "serviceFileReport"
    | "integrationWarnings"
  >,
  options: { problemsOnly?: boolean } = {},
): void {
  if (facts.envProblem !== null) log.err(facts.envProblem);
  for (const error of facts.stateErrors) log.err(error);
  if (facts.envPermissionWarning) log.warn(facts.envPermissionWarning);
  for (const { level, message } of facts.serviceFileReport) {
    if (level !== "info" || !options.problemsOnly) log[level](message);
  }
  for (const warning of facts.integrationWarnings) log.warn(warning);
}

/**
 * Prints what `openmapx check` prints: the problems, the storage and logging
 * results and the services' table. Storage and logging results never print
 * with ✗, which scripts read as a failed check. With `problemsOnly`, as
 * `check --json` prints beside its document, only the warnings and errors
 * the facts and service checks name print, without the table and the services' summary.
 */
export function printCheckReport(
  facts: CheckFacts,
  checks: readonly DiagnosticCheck[],
  options: { probe: boolean; problemsOnly?: boolean },
): void {
  printFactsBeforeListing(facts, options);
  for (const problem of facts.userProblems) log.err(problem);
  for (const entry of checks) {
    if (options.problemsOnly && entry.id.startsWith("service.") && entry.status !== "pass") {
      const line = `${entry.id}: ${entry.message}`;
      if (entry.status === "fail") log.err(line);
      else log.warn(line);
    } else if (entry.id.startsWith("storage:")) {
      const line = `Storage ${entry.id.slice("storage:".length)}: ${entry.message}`;
      if (entry.status !== "pass") log.warn(line);
      else if (!options.problemsOnly) log.info(line);
    } else if (entry.id.startsWith("logging:") && entry.status !== "pass") {
      log.warn(`Logging ${entry.id.slice("logging:".length)}: ${entry.message}`);
    } else if (entry.id === "logging.mode" && entry.status !== "pass") {
      log.warn(entry.message);
    }
  }
  if (options.problemsOnly) return;

  if (facts.rows.length === 0) {
    log.warn("No compose services found in the current project.");
    return;
  }

  const report = facts.rows.map((row) => {
    const service = row.Service ?? "(unknown)";
    const state = (row.State ?? "unknown").toLowerCase();
    const health = (row.Health ?? "").toLowerCase();
    let status = "ok";
    if (row.stoppedReason !== undefined) status = "expected";
    else if (state !== "running") status = "not-running";
    else if (health === "unhealthy") status = "unhealthy";
    else if (health === "starting") status = "starting";
    let probe = "—";
    if (options.probe && state === "running" && health !== "starting") {
      const probed = facts.probes.get(service);
      if (probed === undefined) probe = skippedProbeDetail(service);
      else probe = probed.status !== "fail" ? probed.status : `fail: ${probed.detail}`;
      if (probed?.status === "fail" && status === "ok") status = "probe-fail";
    }
    return { service, state, health: health || "—", status, probe };
  });

  console.log(
    table(
      [
        { key: "service", header: "Service" },
        { key: "state", header: "State" },
        { key: "health", header: "Health" },
        { key: "probe", header: "Probe" },
        { key: "status", header: "Status" },
      ],
      report,
    ),
  );

  // Keep the table narrow even when a service reports index and refresh details.
  for (const [service, probe] of facts.probes) {
    if (!probe.detail || probe.status === "fail") continue;
    const message = `${service}: ${probe.detail}`;
    if (probe.status === "warn") log.warn(message);
    else log.info(message);
  }

  const failures = report.filter(
    (row) =>
      row.status === "unhealthy" || row.status === "probe-fail" || row.state === "restarting",
  );
  const starting = report.filter((row) => row.status === "starting");
  const down = report.filter((row) => row.status === "not-running" && row.state !== "restarting");
  if (starting.length > 0) {
    log.warn(`${starting.length} service${starting.length === 1 ? "" : "s"} still starting.`);
  }
  if (down.length > 0) log.err(`Not running: ${down.map((row) => row.service).join(", ")}.`);
  if (failures.length > 0) {
    log.err(
      `${failures.length} service${failures.length === 1 ? "" : "s"} unhealthy, restarting, or failing app-level probe.`,
    );
  }
  if (down.length > 0 || failures.length > 0) return;
  if (!report.some((row) => row.probe === "warn")) log.ok("All running services look healthy.");
}
