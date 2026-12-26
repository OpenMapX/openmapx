import { accountSessionOperations } from "@openmapx/core/api-contracts";
import { createContractRouteRegistrar } from "./contract-route";

export const registerAccountSessionsRoute = createContractRouteRegistrar(accountSessionOperations, {
  tag: "account-sessions",
  schemaPrefix: "AccountSessions",
  label: "account session",
  reuseSchemas: true,
  validationPhase: "preHandler",
});
