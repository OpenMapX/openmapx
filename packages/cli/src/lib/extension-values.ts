import { randomBytes } from "node:crypto";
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
} from "./extension-admin";
import { keyBytes } from "./extension-overlay";

type Decision = services.ExtensionDecision;
type Values = ReturnType<typeof services.readExtensionValues>;
type Entry = NonNullable<Decision["manifest"]["config"]>[number];
export type SettingInputs = { set?: string[]; setFile?: string[] };
const hostKey = (e: Entry) =>
  e.targets.some((t) => "capability" in t || t.component.startsWith("service:"));
export async function stageHostValues(
  infra: string,
  record: services.ExtensionRecord,
  inputs: SettingInputs,
  inspected: ReadonlyMap<string, { manifest: services.ServiceManifest }>,
  transfers: Values = [],
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }> = new Map(),
) {
  const { id, previous, next, pending } = record;
  if (!pending) throw Error("Expected an extension decision");
  const config = next.manifest.config ?? [];
  const collected = collectSettings(inputs.set, inputs.setFile);
  refuseSecretsOnCommandLine({ settings: config }, collected);
  if (collected.fromStandardInput) await readSettingFromStandardInput(collected);
  const supplied = collected.settings ?? {};
  const stored = previous ? services.readExtensionValues(infra, previous, true) : [];
  const old = new Map(stored.filter((v) => !("dormant" in v)).map((v) => [v.key, v]));
  const dormant = new Map<string, Extract<Values[number], { dormant: true }>>();
  for (const item of stored) {
    if (!("sealed" in item)) continue;
    const generated = previous?.manifest.config?.some((e) => e.key === item.key && e.generated);
    if (!("dormant" in item) && !generated) continue;
    if (previous?.sourceUrl !== next.sourceUrl || previous?.catalogUrl !== next.catalogUrl)
      throw Error("A generated extension setting belongs to another source");
    const entry = config.find((e) => e.key === item.key);
    if ("dormant" in item) dormant.set(item.key, item);
    else if (!entry?.generated || !hostKey(entry)) {
      dormant.set(item.key, { ...item, dormant: true });
      old.delete(item.key);
    }
  }
  const manifests = new Map([...inspected].map(([id, s]) => [id, s.manifest]));
  const saved: Values = [],
    deltas: Values = [];
  for (const key of Object.keys(supplied)) {
    const entry = config.find((c) => c.key === key);
    if (!entry || entry.generated || (!hostKey(entry) && pending.action === "settings"))
      throw Error("Setting is unknown, generated or managed by Admin");
  }
  if (pending.action === "settings" && !Object.keys(supplied).length)
    throw Error("No settings supplied");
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
    const host = hostKey(entry);
    const integration = entry.targets.some(
      (t) => "component" in t && t.component.startsWith("integration:"),
    );
    let value = old.get(key) ?? transfers.find((v) => v.key === key);
    let text = Object.hasOwn(supplied, key) ? supplied[key] : undefined;
    const hidden = dormant.get(key);
    if (hidden && entry.generated) {
      if (!host || integration)
        throw Error("Cannot transfer a dormant generated secret to an integration");
      value = { key, sealed: hidden.sealed };
      dormant.delete(key);
    }
    if (value && "sealed" in value !== !!entry.secret) value = undefined;
    if (!value && host && text === undefined) {
      if (entry.generated) text = randomBytes(services.GENERATED_SECRET_BYTES).toString("hex");
      else text = entry.default;
    }
    if (text !== undefined) {
      if (
        text.length >
          (entry.secret
            ? EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH
            : EXTENSION_SETTING_VALUE_MAX_LENGTH) ||
        text.includes("\0") ||
        (!text && (entry.secret || entry.default !== ""))
      )
        throw Error("Invalid extension setting");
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
    if (!value && services.entryRequired(next.manifest, entry, manifests))
      throw Error("A required extension setting is missing");
    if (!value) continue;
    if ("value" in value && value.value) {
      if (value.value.length > EXTENSION_SETTING_VALUE_MAX_LENGTH)
        throw Error("Invalid extension setting");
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
          throw Error("Invalid extension setting");
      }
    }
    for (const target of services.settingServiceTargets(id, entry.targets)) {
      if (process.env[services.serviceConfigEnvName(target.serviceId, target.key)] !== undefined)
        throw Error("A managed extension setting has an environment override");
      if (
        "value" in value &&
        value.value &&
        !services.validateTrustedConfigurationValues(
          { [target.key]: value.value },
          manifests.get(target.serviceId)?.configSchema,
        )
      )
        throw Error("Invalid extension setting");
    }
    if (host && !("value" in value && value.value === "")) saved.push(value);
    if (integration && (host || text !== undefined || old.has(key))) deltas.push(value);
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
