import z from "zod/v4";
import {
  Account,
  AccountId,
  ApplyChangeBody,
  Attempt,
  AttemptKey,
  ChangePreview,
  CompleteLoginBody,
  Configuration,
  Costs,
  Decision,
  Denial,
  DenyFeedsBody,
  FeedDetail,
  FeedId,
  FeedView,
  ImportLoginBody,
  InstanceStatus,
  Intake,
  LoginStart,
  PauseFeedsBody,
  PreviewChangeRequest,
  PreviewDigest,
  RepairInstanceBody,
  ResumeFeedsBody,
  Rollback,
  SetCredentialsBody,
} from "../../../conditions-administration/generated/models";

/**
 * What the administration page and this host's own route exchange. The shapes
 * are the service's, generated from its published document. The route supplies
 * who acts from the signed-in session, so no request can name somebody else.
 */
/** Why the installed service can or cannot be administered from here. */
export const conditionsAdministrationStateSchema = z.enum([
  "ready",
  "not_installed",
  "disabled",
  "service_off",
  "remote",
  "unsupported",
  "not_reachable",
  "not_provisioned",
]);
export const conditionsAdministrationSchema = z.strictObject({
  state: conditionsAdministrationStateSchema,
  /** The installed extension's version. */
  version: z.string().optional(),
  instanceId: z.string().optional(),
  /** The service that is administered, for the host's own commands. */
  serviceId: z.string(),
  /** The server the map reads instead of the local service, without credentials. */
  remoteEndpoint: z.string().optional(),
  /** The second process, which polls the feeds assigned to `heavy`. */
  heavy: z.strictObject({
    serviceId: z.string(),
    state: z.enum(["enabled", "off", "not_installed"]),
  }),
});

/** Why, and the name the page gives its attempt: what every request that decides says at least. */
export const conditionsReasonBodySchema = RepairInstanceBody;
export const conditionsReasonSchema = RepairInstanceBody.shape.reason;
export const conditionsRequestSchema = RepairInstanceBody.shape.request;
/** A decision, with the administrator's name where this host still knows the account. */
export const conditionsDecisionSchema = Decision.extend({ actorName: z.string().optional() });
export const conditionsStatusSchema = InstanceStatus.extend({
  decisions: z.array(conditionsDecisionSchema),
});
export const conditionsAttemptSchema = Attempt.extend({
  decision: conditionsDecisionSchema.optional(),
});

/** One address of a feed's publisher, by its name in the feed's definition. */
const conditionsEndpointSchema = z.object({
  endpoint: z.string(),
  /** When all it says of the feed was last accepted. One that only lists changes to another has none. */
  acceptedAt: z.string().optional(),
  /** When the first part of what it vouches for lapses, unless it is renewed. */
  standsUntil: z.string().optional(),
  /** From when it may be asked again. An instant in the past says that it is due. */
  nextRequestAt: z.string().optional(),
});
/** What the service tells its readers about one feed, and its administration API does not. */
export const conditionsFeedEndpointsSchema = z.object({
  endpoints: z.array(conditionsEndpointSchema),
  /** Publishers within a collected feed whose records are left out for the licence they state, if any. */
  leftOut: z.array(z.object({ source: z.string(), license: z.string().optional() })),
});

/** A preview decides nothing, so nobody is named with it. */
export const conditionsPreviewBodySchema = PreviewChangeRequest;

export {
  Account as conditionsAccountStandingSchema,
  AccountId as conditionsAccountSchema,
  ApplyChangeBody as conditionsApplyBodySchema,
  AttemptKey as conditionsAttemptKeySchema,
  ChangePreview as conditionsPreviewSchema,
  CompleteLoginBody as conditionsLoginAnswerBodySchema,
  Configuration as conditionsConfigurationSchema,
  Costs as conditionsCostsSchema,
  Denial as conditionsDenialSchema,
  DenyFeedsBody as conditionsDenyBodySchema,
  FeedDetail as conditionsFeedDetailSchema,
  FeedId as conditionsFeedIdSchema,
  FeedView as conditionsFeedSchema,
  ImportLoginBody as conditionsLoginImportBodySchema,
  Intake as conditionsIntakeSchema,
  LoginStart as conditionsLoginStartSchema,
  PauseFeedsBody as conditionsFeedsBodySchema,
  PreviewDigest as conditionsDigestSchema,
  ResumeFeedsBody as conditionsResumeBodySchema,
  Rollback as conditionsRollbackSchema,
  SetCredentialsBody as conditionsCredentialsBodySchema,
};

/** Every failure of the family says which kind it is, so that the page can say what to do. */
export const conditionsErrorCodeSchema = z.enum([
  /** This installation cannot be administered here; `state` says why. */
  "CONDITIONS_NOT_ADMINISTRABLE",
  /** Nothing was sent: the service does not answer. */
  "CONDITIONS_UNREACHABLE",
  /** The answer was lost: a change may have taken effect. */
  "CONDITIONS_UNCERTAIN",
  "CONDITIONS_INVALID_ANSWER",
  /** The service refuses this host: its token or instance id differs. */
  "CONDITIONS_NOT_ACCEPTED",
  /** Something else changed since the preview. */
  "CONDITIONS_STALE",
  "CONDITIONS_BUSY",
  "CONDITIONS_NOT_FOUND",
  "CONDITIONS_REFUSED",
  "CONDITIONS_TOO_LARGE",
  /** The publisher or provider the service had to ask did not answer usefully. */
  "CONDITIONS_PROVIDER_FAILED",
  "CONDITIONS_FAILED",
]);
/** One envelope for every failure: this family's, with one of the codes above, and the framework's. */
export const conditionsErrorSchema = z.strictObject({
  error: z.string(),
  code: z.string().optional(),
  state: conditionsAdministrationStateSchema.optional(),
  message: z.string().optional(),
  statusCode: z.number().int().optional(),
});

export type ConditionsAdministration = z.infer<typeof conditionsAdministrationSchema>;
export type ConditionsAdministrationState = z.infer<typeof conditionsAdministrationStateSchema>;
export type ConditionsErrorCode = z.infer<typeof conditionsErrorCodeSchema>;
export type ConditionsError = z.infer<typeof conditionsErrorSchema>;
export type ConditionsStatus = z.infer<typeof conditionsStatusSchema>;
export type ConditionsDecision = z.infer<typeof conditionsDecisionSchema>;
export type ConditionsAttempt = z.infer<typeof conditionsAttemptSchema>;
export type ConditionsFeed = z.infer<typeof FeedView>;
export type ConditionsFeedDetail = z.infer<typeof FeedDetail>;
export type ConditionsFeedEndpoints = z.infer<typeof conditionsFeedEndpointsSchema>;
export type ConditionsPreview = z.infer<typeof ChangePreview>;
export type ConditionsPreviewBody = z.infer<typeof PreviewChangeRequest>;
export type ConditionsChange = Extract<ConditionsPreviewBody, { change: unknown }>["change"];
export type ConditionsApplyBody = z.infer<typeof ApplyChangeBody>;
export type ConditionsConfiguration = z.infer<typeof Configuration>;
export type ConditionsCosts = z.infer<typeof Costs>;
export type ConditionsCapacity = NonNullable<ConditionsCosts["capacity"]>;
export type ConditionsAccountStanding = z.infer<typeof Account>;
export type ConditionsDenial = z.infer<typeof Denial>;
export type ConditionsIntake = z.infer<typeof Intake>;
export type ConditionsLoginStart = z.infer<typeof LoginStart>;
