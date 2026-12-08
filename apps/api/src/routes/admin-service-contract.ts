import { serviceAdminOperations } from "@openmapx/core/api-contracts";
import { ConfigurationPrerequisiteFailure } from "../services/admin-job-failure";
import {
  ConfigurationSourceOwned,
  IntegrationConfigurationConflict,
} from "../services/configuration-ownership-view";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../services/open-update-guard";
import { MaintenanceRequestConflict } from "../services/retained-maintenance-job";
import { TrustedConfigurationApplyError } from "../services/trusted-config-outcome";
import { createAdminRouteRegistrar } from "./admin-contract";

const register = createAdminRouteRegistrar(serviceAdminOperations, {
  tag: "service-admin",
  documentOptionalBodies: true,
  validationPhase: "preHandler",
});

/**
 * Domain errors may contain host/configuration inputs; never expose those.
 * The exception is a configuration apply the operator can fix (an override
 * render may not use), whose reason names files only, and the refusal of a
 * host change while an update is open, which names releases only.
 */
export const registerServiceAdminRoute: typeof register = (app, operation, handler, options) =>
  register(
    app,
    operation,
    async (request, reply) => {
      try {
        return await handler(request, reply);
      } catch (error) {
        if (error instanceof MaintenanceRequestConflict)
          return reply.code(409).send({ error: "Idempotency-Key belongs to another request" });
        if (error instanceof IntegrationConfigurationConflict)
          return reply.code(409).send({ code: error.code, error: error.message });
        if (error instanceof ConfigurationSourceOwned)
          return reply
            .code(409)
            .send({ code: error.code, error: error.message, ownership: error.ownership });
        if (
          error instanceof ConfigurationPrerequisiteFailure ||
          error instanceof UpdateOpenConflict ||
          error instanceof UpdateOpenUnknown
        )
          return reply.code(409).send({ error: error.message });
        if (error instanceof TrustedConfigurationApplyError && error.statusCode === 409) {
          return reply.code(409).send(error.reply());
        }
        return reply.code(500).send({ error: "Service administration failed" });
      }
    },
    {
      ...options,
      beforeValidation: options?.beforeValidation
        ? async (request, reply) => {
            try {
              return await options.beforeValidation?.(request, reply);
            } catch {
              return reply.code(500).send({ error: "Service administration failed" });
            }
          }
        : undefined,
    },
  );
