/** A settled failure whose safe evidence must survive both DB and live publication. */
export class AdminJobFailure extends Error {
  constructor(
    message: string,
    readonly result: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AdminJobFailure";
  }
}

/** A fixed observed prerequisite, never publication or cleanup authority. */
export class ConfigurationPrerequisiteFailure extends AdminJobFailure {
  readonly statusCode = 409;
  constructor() {
    super("Apply or update Data Manager before changing instance configuration.", {
      errorCode: "CONFIGURATION_PREREQUISITE",
      configuration: {
        outcome: "not_committed",
        reason: "conflict",
        cleanupFailed: false,
        registryUpdateFailed: false,
      },
    });
    this.name = "ConfigurationPrerequisiteFailure";
  }
}

/** A job's public result from its handler's checkpoint view: the handler's own
 * keys stay in its protocol. The stored result holds only the public part. */
export function publicAdminJobResult<T>(result: T): T {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  return Object.fromEntries(Object.entries(result).filter(([key]) => !key.startsWith("_"))) as T;
}

export class JobObservationPending extends Error {
  constructor(
    readonly reason: "transport" | "recovery_required" | "invalid_identity" | "busy",
    readonly detail?: string,
  ) {
    super("Administrative job observation is pending");
  }
}

/** A retained maintenance request stays private; the rest of the payload is public. */
export function publicAdminJobPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => key !== "_maintenanceRequest"),
  );
}
