import { PLATFORM_VERSION as protocolVersion } from "@openmapx/extension-contracts/platform";

export type { LocalizedText } from "@openmapx/core/types/roadConditions";
export type {
  IntegrationDataSource,
  IntegrationManifest,
} from "@openmapx/extension-contracts/integration";
export const PLATFORM_VERSION: string = protocolVersion;
export type {
  CustomHealthCheckFn,
  DatabaseClient,
  DatabaseTransaction,
  HealthCheckResult,
  HttpClient,
  HttpClientOptions,
  HttpResponse,
  IntegrationContext,
  Logger,
  ParamlessRouteRequest,
  ResponseOptions,
  RouteHandler,
  RouteOptions,
  RouteParams,
  RouteRequest,
  ScheduleOptions,
  SecretsClient,
  SubjectDataHandler,
} from "@openmapx/integration-framework/context";
export { httpError } from "@openmapx/integration-framework/http-error";
export type { ProviderCallContext } from "@openmapx/integration-framework/provider-execution";
export type {
  QuotaDecision,
  QuotaWindow,
  UpstreamCacheRead,
  UpstreamCacheTtl,
  UpstreamRuntime,
} from "@openmapx/integration-framework/upstream-runtime";
export type { CacheClient } from "@openmapx/mobility-core/cache";
export type { CacheWriter } from "@openmapx/mobility-core/cache-writer";
