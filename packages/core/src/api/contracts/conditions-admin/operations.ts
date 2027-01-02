import z from "zod/v4";
import { type AdminOperation, adminCommonResponses, adminJson } from "../admin";
import {
  conditionsAccountSchema,
  conditionsAccountStandingSchema,
  conditionsAdministrationSchema,
  conditionsApplyBodySchema,
  conditionsAttemptKeySchema,
  conditionsAttemptSchema,
  conditionsConfigurationSchema,
  conditionsCostsSchema,
  conditionsCredentialsBodySchema,
  conditionsDecisionSchema,
  conditionsDenialSchema,
  conditionsDenyBodySchema,
  conditionsDigestSchema,
  conditionsErrorSchema,
  conditionsFeedDetailSchema,
  conditionsFeedEndpointsSchema,
  conditionsFeedIdSchema,
  conditionsFeedSchema,
  conditionsFeedsBodySchema,
  conditionsIntakeSchema,
  conditionsLoginAnswerBodySchema,
  conditionsLoginImportBodySchema,
  conditionsLoginStartSchema,
  conditionsPreviewBodySchema,
  conditionsPreviewSchema,
  conditionsReasonBodySchema,
  conditionsReasonSchema,
  conditionsRequestSchema,
  conditionsResumeBodySchema,
  conditionsRollbackSchema,
  conditionsStatusSchema,
} from "./common";

const base = "/api/admin/conditions" as const;
const failure = adminJson(conditionsErrorSchema);
const failures = {
  400: failure,
  401: failure,
  403: failure,
  404: failure,
  409: failure,
  413: failure,
  415: failure,
  422: failure,
  429: adminCommonResponses[429],
  500: failure,
  502: failure,
  503: failure,
} as const;
const responses = <S extends z.ZodType>(schema: S) => ({ ...failures, 200: adminJson(schema) });
const get = <S extends z.ZodType>(path: string, schema: S) => ({
  method: "GET" as const,
  path: `${base}${path}` as const,
  auth: "admin" as const,
  responses: responses(schema),
});
const find = <S extends z.ZodType, R extends AdminOperation["request"]>(
  path: string,
  schema: S,
  request: R,
) => ({ ...get(path, schema), request });
const send = <
  S extends z.ZodType,
  const M extends "POST" | "PUT",
  R extends AdminOperation["request"],
>(
  method: M,
  path: string,
  schema: S,
  request: R,
) => ({
  method,
  path: `${base}${path}` as const,
  auth: "admin" as const,
  request,
  responses: responses(schema),
});
const account = z.strictObject({ account: conditionsAccountSchema });

/** The administration of the installed conditions service. See `ConditionsPage` for its use. */
export const conditionsAdminOperations = {
  getConditionsAdministration: {
    method: "GET",
    path: base,
    auth: "admin",
    responses: responses(conditionsAdministrationSchema),
  },
  getConditionsStatus: get("/status", conditionsStatusSchema),
  listConditionsFeeds: get("/feeds", z.array(conditionsFeedSchema)),
  getConditionsFeed: find("/feeds/:id", conditionsFeedDetailSchema, {
    params: z.strictObject({ id: conditionsFeedIdSchema }),
  }),
  getConditionsFeedEndpoints: find("/feeds/:id/endpoints", conditionsFeedEndpointsSchema, {
    params: z.strictObject({ id: conditionsFeedIdSchema }),
  }),
  checkConditionsRelease: send("POST", "/release/check", conditionsIntakeSchema, {
    body: conditionsReasonBodySchema,
  }),
  importConditionsRelease: {
    method: "POST",
    path: `${base}/release/import`,
    auth: "admin",
    request: {
      query: z.strictObject({ reason: conditionsReasonSchema, request: conditionsRequestSchema }),
    },
    requestBody: { kind: "bytes", mediaType: "application/octet-stream" },
    responses: responses(conditionsIntakeSchema),
  },
  getConditionsRollback: get("/release/rollback", conditionsRollbackSchema),
  previewConditionsChange: send("POST", "/preview", conditionsPreviewSchema, {
    body: conditionsPreviewBodySchema,
  }),
  applyConditionsChange: send("POST", "/apply", conditionsDecisionSchema, {
    body: conditionsApplyBodySchema,
  }),
  getConditionsCosts: get("/costs", conditionsCostsSchema),
  getConditionsPreset: find("/presets/:kind", conditionsConfigurationSchema, {
    params: z.strictObject({ kind: z.enum(["regional", "national", "publisher"]) }),
    query: z.strictObject({
      /** West, south, east and north, separated by commas. */
      area: z
        .string()
        .regex(/^-?\d+(?:\.\d+)?(?:,-?\d+(?:\.\d+)?){3}$/)
        .max(100)
        .optional(),
    }),
  }),
  exportConditionsConfiguration: get("/configuration", conditionsConfigurationSchema),
  listConditionsDecisions: find("/decisions", z.array(conditionsDecisionSchema), {
    query: z.strictObject({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
  }),
  getConditionsDecision: find("/decisions/:preview", conditionsDecisionSchema, {
    params: z.strictObject({ preview: conditionsDigestSchema }),
  }),
  getConditionsAttempt: find("/attempts/:key", conditionsAttemptSchema, {
    params: z.strictObject({ key: conditionsAttemptKeySchema }),
  }),
  denyConditionsFeeds: send("POST", "/deny", conditionsDenialSchema, {
    body: conditionsDenyBodySchema,
  }),
  pauseConditionsFeeds: send("POST", "/pause", conditionsDecisionSchema, {
    body: conditionsFeedsBodySchema,
  }),
  resumeConditionsFeeds: send("POST", "/resume", conditionsDecisionSchema, {
    body: conditionsResumeBodySchema,
  }),
  repairConditions: send("POST", "/repair", conditionsDecisionSchema, {
    body: conditionsReasonBodySchema,
  }),
  listConditionsAccounts: get("/accounts", z.array(conditionsAccountStandingSchema)),
  setConditionsCredentials: send(
    "PUT",
    "/accounts/:account/credentials",
    conditionsDecisionSchema,
    {
      params: account,
      body: conditionsCredentialsBodySchema,
    },
  ),
  revokeConditionsCredentials: send("POST", "/accounts/:account/revoke", conditionsDecisionSchema, {
    params: account,
    body: conditionsReasonBodySchema,
  }),
  beginConditionsLogin: send("POST", "/accounts/:account/login", conditionsLoginStartSchema, {
    params: account,
  }),
  completeConditionsLogin: send(
    "POST",
    "/accounts/:account/login/complete",
    conditionsDecisionSchema,
    { params: account, body: conditionsLoginAnswerBodySchema },
  ),
  importConditionsLogin: send("POST", "/accounts/:account/login/import", conditionsDecisionSchema, {
    params: account,
    body: conditionsLoginImportBodySchema,
  }),
} as const satisfies Record<string, AdminOperation>;
