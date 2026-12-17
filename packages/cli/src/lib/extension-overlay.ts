import { join } from "node:path";
import { services } from "@openmapx/core/server";

type Decision = services.ExtensionDecision;
type Values = ReturnType<typeof services.readExtensionValues>;
export function keyBytes(infra: string) {
  const key = services
    .readKeyFile(join(infra, services.RECOVERY_KIT_PATHS.secretsKey), "Secrets key")
    .bytes.toString("utf8")
    .trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw Error("Invalid secrets key");
  return Buffer.from(key, "base64url");
}

export function overlayHostValues(
  infra: string,
  input: services.ConfigurationInput,
  loaded: readonly services.LoadedService[],
  transactionId?: string,
  env: Record<string, string | undefined> = process.env,
) {
  const records = services.extensionRecords(infra);
  const configs = new Map(input.serviceConfigs.map((row) => [row.serviceId, row.values]));
  const secrets = new Map(input.serviceSecrets.map((row) => [row.serviceId, row.values]));
  function project(decision: Decision, values: Values) {
    const { manifest } = decision;
    for (const entry of manifest.config ?? []) {
      const value = values.find((v) => v.key === entry.key);
      for (const { serviceId, key } of services.settingServiceTargets(manifest.id, entry.targets)) {
        const service = loaded.find((s) => s.manifest.id === serviceId);
        const consumer = Object.hasOwn(services.PLATFORM_CAPABILITY_CONSUMERS, serviceId);
        if (!service || (consumer ? !service.isBuiltIn : service.extension?.id !== manifest.id))
          continue;
        if (env[services.serviceConfigEnvName(serviceId, key)] !== undefined)
          throw Error("A managed extension setting has an environment override");
        const plain = configs.get(serviceId);
        const secret = secrets.get(serviceId);
        if (plain) delete plain[key];
        if (secret) delete secret[key];
        if (!value) continue;
        if (
          consumer &&
          !entry.targets.some(
            (t) =>
              "capability" in t &&
              services.capabilitySecretKey(t.capability, manifest.id) === key &&
              loaded.some(
                (s) =>
                  s.enabled &&
                  s.extension?.id === manifest.id &&
                  services.getProvidedCapabilityNames(s.manifest.provides).includes(t.capability),
              ),
          )
        )
          continue;
        if ("sealed" in value) {
          const target = secret ?? {};
          if (!secret) {
            secrets.set(serviceId, target);
            input.serviceSecrets.push({ serviceId, values: target });
          }
          target[key] = services.openSecret(
            keyBytes(infra),
            value.sealed,
            services.extensionSettingAad(manifest.id, entry.key),
          );
        } else {
          const target = plain ?? {};
          if (!plain) {
            configs.set(serviceId, target);
            input.serviceConfigs.push({ serviceId, values: target });
          }
          target[key] = value.value;
        }
      }
    }
  }
  for (const record of records) {
    if (record.pending && record.pending.transactionId !== transactionId)
      throw Error("Recover the pending extension change before rendering");
    if (record.previous) project(record.previous, []);
    if (record.next.state !== "retained")
      project(
        record.next,
        record.next.state === "enabled" ? services.readExtensionValues(infra, record.next) : [],
      );
  }
}
