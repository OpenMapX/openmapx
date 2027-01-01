import z from "zod/v4";
import {
  Account,
  ApplyChangeRequest,
  ChangePreview,
  CompleteLoginRequest,
  Configuration,
  Costs,
  Decision,
  Denial,
  DenyFeedsRequest,
  FeedDetail,
  FeedView,
  ImportLoginRequest,
  InstanceStatus,
  Intake,
  LoginStart,
  PauseFeedsRequest,
  PreviewChangeRequest,
  Rollback,
  SetCredentialsRequest,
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

export const conditionsReasonSchema = z.string().trim().min(1).max(1_000);
export const conditionsReasonBodySchema = z.strictObject({ reason: conditionsReasonSchema });
export const conditionsFeedIdSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(200);
export const conditionsAccountSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(200);
export const conditionsDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** A decision, with the administrator's name where this host still knows the account. */
export const conditionsDecisionSchema = Decision.extend({ actorName: z.string().optional() });
export const conditionsStatusSchema = InstanceStatus.extend({
  decisions: z.array(conditionsDecisionSchema),
});

export const conditionsPreviewBodySchema = PreviewChangeRequest;
export const conditionsApplyBodySchema = ApplyChangeRequest.omit({ actor: true });
export const conditionsFeedsBodySchema = PauseFeedsRequest.omit({ actor: true });
export const conditionsDenyBodySchema = DenyFeedsRequest.omit({ actor: true });
export const conditionsCredentialsBodySchema = SetCredentialsRequest.omit({ actor: true });
export const conditionsLoginAnswerBodySchema = CompleteLoginRequest.omit({ actor: true });
export const conditionsLoginImportBodySchema = ImportLoginRequest.omit({ actor: true });

export {
  Account as conditionsAccountStandingSchema,
  ChangePreview as conditionsPreviewSchema,
  Configuration as conditionsConfigurationSchema,
  Costs as conditionsCostsSchema,
  Denial as conditionsDenialSchema,
  FeedDetail as conditionsFeedDetailSchema,
  FeedView as conditionsFeedSchema,
  Intake as conditionsIntakeSchema,
  LoginStart as conditionsLoginStartSchema,
  Rollback as conditionsRollbackSchema,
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
export type ConditionsFeed = z.infer<typeof FeedView>;
export type ConditionsFeedDetail = z.infer<typeof FeedDetail>;
export type ConditionsPreview = z.infer<typeof ChangePreview>;
export type ConditionsPreviewBody = z.infer<typeof PreviewChangeRequest>;
export type ConditionsChange = NonNullable<ConditionsPreviewBody["change"]>;
export type ConditionsConfiguration = z.infer<typeof Configuration>;
export type ConditionsCosts = z.infer<typeof Costs>;
export type ConditionsCapacity = NonNullable<ConditionsCosts["capacity"]>;
export type ConditionsAccountStanding = z.infer<typeof Account>;
export type ConditionsDenial = z.infer<typeof Denial>;
export type ConditionsIntake = z.infer<typeof Intake>;
export type ConditionsLoginStart = z.infer<typeof LoginStart>;
