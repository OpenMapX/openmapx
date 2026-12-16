import {
  ATTENTION_KEY_PATTERN,
  type AttentionInput,
  attentionActionSchema,
  attentionInputSchema,
} from "@openmapx/core/api-contracts";
import { describe, expect, it } from "vitest";
import { SAFE_MODE_ATTENTION_KEY } from "../../../safe-mode";
import { BACKUP_ATTENTION_KEYS } from "../../backup-attention";
import { OPERATIONS_PROBES, OPERATIONS_SWEEP_TASK } from "../../operations-sweep";
import { WATCHDOG_HOOK_PREFIXES } from "../../operations-watchdog";
import { UPDATE_ATTENTION_KEYS } from "../../update-attention";
import { OPERATIONS_ITEM_TEXT, type OperationsItemText, operationsItem } from "../item-text";

// Every key form the operations items use. These keys and their meanings are
// stored on installed instances, so a later release must keep reading them.
const JOB_ID = "0193b4a0-0000-7000-8000-000000000000";
const TEXT = OPERATIONS_ITEM_TEXT;
const SAMPLES: Array<{
  form: keyof typeof OPERATIONS_ITEM_TEXT;
  key: string;
  text: OperationsItemText;
}> = [
  {
    form: "ops-agent-unreachable",
    key: "ops-agent-unreachable",
    text: TEXT["ops-agent-unreachable"]({ errorClass: "network" }),
  },
  {
    form: "service-unhealthy",
    key: "service-unhealthy:pelias-pip",
    text: TEXT["service-unhealthy"]({ serviceId: "pelias-pip" }),
  },
  {
    form: "service-stopped",
    key: "service-stopped:x",
    text: TEXT["service-stopped"]({ serviceId: "x" }),
  },
  {
    form: "service-unverified",
    key: "service-unverified:x",
    text: TEXT["service-unverified"]({ serviceId: "x" }),
  },
  {
    form: "service-crash-loop",
    key: "service-crash-loop:x",
    text: TEXT["service-crash-loop"]({ serviceId: "x" }),
  },
  {
    form: "service-watchdog-restarted",
    key: "service-watchdog-restarted:x",
    text: TEXT["service-watchdog-restarted"]({ serviceId: "x", jobId: JOB_ID }),
  },
  {
    form: "service-watchdog-exhausted",
    key: "service-watchdog-exhausted:x",
    text: TEXT["service-watchdog-exhausted"]({ serviceId: "x" }),
  },
  {
    form: "storage-low",
    key: "storage-low:docker",
    text: TEXT["storage-low"]({ filesystem: "docker" }),
  },
  {
    form: "job-failed",
    key: "job-failed:data-manager:transit.sync",
    text: TEXT["job-failed"]({ type: "transit.sync", jobId: JOB_ID, source: "data-manager" }),
  },
  {
    form: "job-recovery-required",
    key: `job-recovery-required:${JOB_ID}`,
    text: TEXT["job-recovery-required"]({ type: "x", jobId: JOB_ID, source: "application" }),
  },
  {
    form: "integration-load-failed",
    key: "integration-load-failed:x",
    text: TEXT["integration-load-failed"]({ integrationId: "x" }),
  },
  {
    form: "geocoding-empty",
    key: "geocoding-empty",
    text: TEXT["geocoding-empty"](),
  },
  {
    form: "integration-unhealthy",
    key: "integration-unhealthy:x",
    text: TEXT["integration-unhealthy"]({ integrationId: "x" }),
  },
  {
    form: "integration-task-failing",
    key: "integration-task-failing:x:nightly-sync",
    text: TEXT["integration-task-failing"]({ integrationId: "x", task: "nightly-sync" }),
  },
  {
    form: "tls-certificate-expiring",
    key: "tls-certificate-expiring",
    text: TEXT["tls-certificate-expiring"]({ days: 5 }),
  },
  {
    form: "tls-certificate-untrusted",
    key: "tls-certificate-untrusted",
    text: TEXT["tls-certificate-untrusted"](),
  },
  {
    form: "notifications-unconfigured",
    key: "notifications-unconfigured",
    text: TEXT["notifications-unconfigured"](),
  },
  {
    form: "notification-delivery-failing",
    key: "notification-delivery-failing:webhook",
    text: TEXT["notification-delivery-failing"]({ channel: "webhook" }),
  },
];

it("carries a translation key and title parameters for every probe", () => {
  for (const { key, text, form } of SAMPLES) {
    expect(attentionInputSchema.parse(operationsItem(key, "warning", text))).toMatchObject({
      code: form,
      params: expect.any(Object),
    });
  }
  expect(TEXT["storage-low"]({ filesystem: "data", sharedWith: ["state"] }).params).toEqual({
    filesystems: "data, state",
  });
});

const siblingKeys = [
  ...Object.values(UPDATE_ATTENTION_KEYS),
  ...Object.values(BACKUP_ATTENTION_KEYS),
  "backup-restored",
  SAFE_MODE_ATTENTION_KEY,
  "extension-withdrawn:",
  "extension-advisory:",
  "integration-schema-ahead:",
  "account-deletion-blocked:",
  "subject-erasure-pending:",
  "extension-selection-retired",
  "extension-selection-dependency",
  "extension-incompatible:",
  "extension-disable-unfinished:",
  "extension-rollback:",
  "capability-consumer-apply:",
];

describe("operations attention keys", () => {
  it("has a title in both catalogues for every sibling key form", async () => {
    const { default: en } = await import("@openmapx/i18n/locales/en.json");
    const { default: de } = await import("@openmapx/i18n/locales/de.json");
    for (const key of siblingKeys) {
      const code = key.split(":")[0] ?? "";
      for (const locale of [en, de])
        expect(locale.adminOverview.attentionTitles).toHaveProperty(code);
    }
  });

  it("covers every key form with stored text", () => {
    expect(SAMPLES.map((sample) => sample.form).sort()).toEqual(
      Object.keys(OPERATIONS_ITEM_TEXT).sort(),
    );
    for (const { form, key } of SAMPLES)
      expect(key === form || key.startsWith(`${form}:`)).toBe(true);
  });

  it("forms keys, sources and actions the attention contract accepts", () => {
    expect("operations").toMatch(/^[a-z][a-z0-9.-]{0,63}$/);
    for (const { key, text } of SAMPLES) {
      expect(key).toMatch(ATTENTION_KEY_PATTERN);
      expect(attentionActionSchema.safeParse(text.action).success, text.action.href).toBe(true);
      const href = text.action.href;
      expect(href.endsWith("/"), href).toBe(false);
      expect(href.split("?")[1] ?? "", href).not.toMatch(/[%+#/:]/);
      const item: AttentionInput = {
        key,
        severity: "warning",
        source: "operations",
        title: text.title,
        ...(text.detail ? { detail: text.detail } : {}),
        action: text.action,
      };
      expect(attentionInputSchema.safeParse(item).success, key).toBe(true);
    }
  });

  it("names its periodic tasks within the scheduler's grammar", () => {
    for (const name of [OPERATIONS_SWEEP_TASK, "operations-sweep", "attention-notifications"])
      expect(name).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  });

  it("owns no key or key prefix of another source", () => {
    const prefixes = [
      ...OPERATIONS_PROBES.flatMap((probe) => probe.prefixes),
      ...WATCHDOG_HOOK_PREFIXES,
      ...SAMPLES.map(({ form, key }) => (key === form ? form : `${form}:`)),
    ];
    for (const prefix of prefixes) {
      expect(prefix).not.toBe("");
      for (const sibling of siblingKeys) {
        expect(sibling.startsWith(prefix), `${prefix} covers ${sibling}`).toBe(false);
        expect(prefix.startsWith(sibling), `${sibling} covers ${prefix}`).toBe(false);
      }
    }
  });

  it("runs the probes of every operations family", () => {
    expect(OPERATIONS_PROBES.map((probe) => probe.name)).toEqual([
      "agent",
      "services",
      "storage",
      "jobs",
      "integrations",
      "certificate",
      "notifications",
    ]);
    expect(OPERATIONS_PROBES.flatMap((probe) => probe.prefixes)).toEqual(
      expect.arrayContaining([
        "storage-low:",
        "job-failed:",
        "job-recovery-required:",
        "integration-unhealthy:",
        "integration-task-failing:",
        "tls-certificate-expiring",
        "tls-certificate-untrusted",
        "notifications-unconfigured",
      ]),
    );
  });
});
