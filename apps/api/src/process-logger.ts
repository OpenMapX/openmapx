import { envString } from "@openmapx/core/server-env";
import pino from "pino";
import { currentIntegrationScope } from "./integration-scope";
import { appLogger } from "./services/app-logger";
import {
  createSafePinoOptions,
  createSafePinoRecordStream,
  protectPinoLogger,
  type SafePinoDestination,
} from "./utils/safe-log-fields";

/** Bound child bindings before serialization, then fan out one sanitized final record. */
export function createProcessLogger(
  level: string,
  stdout: SafePinoDestination,
  admin?: SafePinoDestination,
) {
  const options = createSafePinoOptions(level);
  if (admin) {
    options.mixin = (fields: object) => {
      // The integration logger already supplies its own identity.
      const scope = currentIntegrationScope();
      return scope && !("integration" in fields) ? { integrationId: scope.integrationId } : {};
    };
  }
  return protectPinoLogger(
    pino(options, createSafePinoRecordStream(admin ? [stdout, admin] : [stdout])),
  );
}

const level = envString("LOG_LEVEL", "info");

/** Diagnostics that must stay out of the admin stream and app_log. */
export const stdoutLogger = createProcessLogger(level, process.stdout);

/** Shared by startup, integration discovery and Fastify's request children. */
export const processLogger = createProcessLogger(
  level,
  process.stdout,
  appLogger.createPinoStream(),
);
