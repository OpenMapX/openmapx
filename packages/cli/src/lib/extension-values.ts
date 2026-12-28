import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH,
  EXTENSION_SETTING_VALUE_MAX_LENGTH,
} from "@openmapx/core/api-contracts";
import { validateConfigBody } from "@openmapx/core/configuration-values";
import { services } from "@openmapx/core/server";
import {
  collectSettings,
  readSettingFromStandardInput,
  refuseSecretsOnCommandLine,
  SettingsInputError,
} from "./extension-admin";
import { keyBytes } from "./extension-overlay";

type Decision = services.ExtensionDecision;
type Values = ReturnType<typeof services.readExtensionValues>;
export type SettingInputs = { set?: string[]; setFile?: string[] };
export class DormantSecretError extends Error {
  constructor(key: string, reason?: string) {
    super(
      reason ??
        `The generated secret "${key}" stays dormant. Use a release from the same source with the original generated declaration and recipients, or purge the extension's data.`,
    );
  }
}

export function dormantSecret(
  decision: Decision,
  item: Extract<Values[number], { sealed: unknown }>,
) {
  const declaration = decision.manifest.config?.find((c) => c.key === item.key && c.generated);
  if (!declaration) throw Error("Missing generated secret declaration");
  return {
    key: item.key,
    sealed: item.sealed,
    dormant: true as const,
    publisher: services.publisherKey(decision.sourceUrl, decision.catalogUrl),
    trust: decision.sourceTrust,
    targets: declaration.targets,
  };
}

export function assertDormantRecipient(
  next: Pick<Decision, "sourceTrust" | "sourceUrl" | "catalogUrl">,
  hidden: Extract<Values[number], { dormant: true }>,
  entry: NonNullable<Decision["manifest"]["config"]>[number],
) {
  if (
    !entry.generated ||
    !services.hostOwnsSetting(entry) ||
    hidden.trust !== next.sourceTrust ||
    hidden.publisher !== services.publisherKey(next.sourceUrl, next.catalogUrl) ||
    !isDeepStrictEqual(new Set(hidden.targets), new Set(entry.targets))
  )
    throw new DormantSecretError(hidden.key);
}

export async function stageHostValues(
  infra: string,
  record: services.ExtensionRecord,
  inputs: SettingInputs,
  inspected: ReadonlyMap<string, { manifest: services.ServiceManifest }>,
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }> = new Map(),
  installSelection?: ReadonlySet<string>,
) {
  const { id, previous, next, pending } = record;
  if (!pending) throw Error("Expected an extension decision");
  if (previous && (pending.action === "update" || pending.action === "install")) {
    const problem = services.keptGeneratedSettingProblem(previous, next);
    if (problem) throw new DormantSecretError(problem.key, problem.message);
  }
  const config = next.manifest.config ?? [];
  const collected = collectSettings(inputs.set, inputs.setFile);
  const given = Object.keys(collected.settings ?? {});
  if (collected.fromStandardInput) given.push(collected.fromStandardInput);
  for (const key of given) {
    const entry = config.find((c) => c.key === key);
    if (!entry) throw new SettingsInputError(`This extension has no setting "${key}"`);
    if (entry.generated)
      throw new SettingsInputError(`Setting "${key}" is a generated secret and cannot be set`);
    if (!services.hostOwnsSetting(entry) && pending.action === "settings")
      throw new SettingsInputError(
        `Only integrations use setting "${key}". Change it under Admin → Extensions → Installed`,
      );
  }
  if (pending.action === "settings" && given.length === 0) {
    const settable = config.filter((entry) => !entry.generated);
    if (settable.length === 0)
      throw new SettingsInputError("This extension has no setting that can be changed");
    throw new SettingsInputError(
      settable.some(services.hostOwnsSetting)
        ? "Pass at least one setting with --set <key>=<value> or --set-file <key>=<path>"
        : "Only integrations use the settings of this extension. Change them under Admin → Extensions → Installed",
    );
  }
  // Only a setting this command can change gets the advice to pass it in a file.
  refuseSecretsOnCommandLine({ settings: config }, collected);
  if (collected.fromStandardInput) await readSettingFromStandardInput(collected);
  const supplied = collected.settings ?? {};
  const stored = previous ? services.readExtensionValues(infra, previous, true) : [];
  const old = new Map(stored.filter((v) => !("dormant" in v)).map((v) => [v.key, v]));
  const dormant = new Map<string, Extract<Values[number], { dormant: true }>>();
  for (const item of stored) {
    if (!previous || !("sealed" in item)) continue;
    const entry = config.find((e) => e.key === item.key);
    if ("dormant" in item) dormant.set(item.key, item);
    else if (previous.manifest.config?.some((e) => e.key === item.key && e.generated)) {
      if (
        previous.sourceTrust !== next.sourceTrust ||
        services.publisherKey(previous.sourceUrl, previous.catalogUrl) !==
          services.publisherKey(next.sourceUrl, next.catalogUrl)
      )
        throw new DormantSecretError(item.key);
      if (!entry?.generated || !services.hostOwnsSetting(entry)) {
        dormant.set(item.key, dormantSecret(previous, item));
        old.delete(item.key);
      }
    }
  }
  for (const [key, hidden] of dormant) {
    const entry = config.find((c) => c.key === key);
    if (!entry || (pending.action === "settings" && !Object.hasOwn(supplied, key))) continue;
    assertDormantRecipient(next, hidden, entry);
    old.set(key, { key, sealed: hidden.sealed });
    dormant.delete(key);
  }
  const manifests = new Map([...inspected].map(([id, s]) => [id, s.manifest]));
  const saved: Values = [],
    deltas: Values = [];
  if (pending.action === "settings") {
    const changed = new Set(
      config
        .filter((e) => Object.hasOwn(supplied, e.key))
        .flatMap((e) => services.settingServiceTargets(id, e.targets))
        .map((t) => t.serviceId),
    );
    pending.changedServices = [...changed];

    pending.addedRoots = [];
  }
  for (const entry of config) {
    const { key } = entry;
    const host = services.hostOwnsSetting(entry);
    const integration = entry.targets.some(
      (t) => "component" in t && t.component.startsWith("integration:"),
    );
    let value = host ? old.get(key) : undefined;
    let text = Object.hasOwn(supplied, key) ? supplied[key] : undefined;
    if (value && "sealed" in value !== !!entry.secret) value = undefined;
    if (!value && host && text === undefined) {
      if (entry.generated) text = randomBytes(services.GENERATED_SECRET_BYTES).toString("hex");
      else text = entry.default;
    }
    if (text !== undefined) {
      const limit = entry.secret
        ? EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH
        : EXTENSION_SETTING_VALUE_MAX_LENGTH;
      if (text.length > limit)
        throw new SettingsInputError(`Setting "${key}" is longer than ${limit} characters`);
      if (text.includes("\0"))
        throw new SettingsInputError(`Setting "${key}" must not contain a null character`);
      if (!text && (entry.secret || entry.default !== ""))
        throw new SettingsInputError(`Setting "${key}" must not be empty`);
      value = entry.secret
        ? {
            key,
            sealed: services.sealSecret(
              keyBytes(infra),
              text,
              services.extensionSettingAad(id, key),
            ),
          }
        : { key, value: text };
    }
    if (!value && services.entryRequired(next.manifest, entry, manifests, installSelection))
      throw new SettingsInputError(
        `Required setting "${key}" has no value. Pass it with ${entry.secret ? `--set-file ${key}=<path>` : `--set ${key}=<value>`}`,
      );
    if (!value) continue;
    if ("value" in value && value.value) {
      if (value.value.length > EXTENSION_SETTING_VALUE_MAX_LENGTH)
        throw new SettingsInputError(
          `Setting "${key}" is longer than ${EXTENSION_SETTING_VALUE_MAX_LENGTH} characters`,
        );
      for (const target of entry.targets) {
        const component = services.componentTarget(target);
        if (!component) continue;
        const schema =
          component.kind === "service"
            ? manifests.get(component.id)?.configSchema
            : integrations.get(component.id)?.configSchema;
        if (
          schema &&
          validateConfigBody({ [component.key]: value.value }, schema as Record<string, unknown>, {
            rejectEnabled: false,
            rejectSecrets: true,
          }).errors.length
        )
          throw new SettingsInputError(
            `The value of setting "${key}" is not valid for ${component.kind} "${component.id}"`,
          );
      }
    }
    for (const target of services.settingServiceTargets(id, entry.targets)) {
      const variable = services.serviceConfigEnvName(target.serviceId, target.key);
      if (process.env[variable] !== undefined)
        throw new SettingsInputError(
          `Setting "${key}" is already set by ${variable} in the environment. Remove that variable first`,
        );
      if (
        "value" in value &&
        value.value &&
        !services.validateTrustedConfigurationValues(
          { [target.key]: value.value },
          manifests.get(target.serviceId)?.configSchema,
        )
      )
        throw new SettingsInputError(
          `The value of setting "${key}" is not valid for service "${target.serviceId}"`,
        );
    }
    if (host && !("value" in value && value.value === "")) saved.push(value);
    if (integration && (host || text !== undefined)) deltas.push(value);
  }
  if (dormant.size) next.dormantGenerated = [...dormant.keys()];
  else delete next.dormantGenerated;
  saved.push(...dormant.values());
  if (saved.length)
    services.writeExtensionValues(
      infra,
      next.manifest,
      next.transactionId,
      saved,
      next.dormantGenerated,
    );
  next.settingsRef = saved.length ? next.transactionId : null;
  if (deltas.length) {
    pending.deltaRef = `txn1_${randomBytes(12).toString("hex")}`;
    services.writeExtensionValues(infra, next.manifest, pending.deltaRef, deltas);
  }
}
