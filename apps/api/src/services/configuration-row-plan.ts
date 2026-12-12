import { canonicalJson } from "@openmapx/core/ops";
import type { CandidateState } from "./configuration-candidate";

import type { ConfigurationSavedRow } from "./configuration-saved-rows";

type RowIntent = Omit<ConfigurationSavedRow, "rowVersion">;
type Snapshot = NonNullable<CandidateState["sourceRows"]>;

export function rowVersion(row: object): string {
  const version = (row as { _rowVersion?: unknown })._rowVersion;
  if (typeof version !== "string" || !/^\d{1,10}$/.test(version))
    throw Error("Configuration row version unavailable");
  return version;
}

function lookup(
  snapshot: Snapshot,
  kind: Exclude<RowIntent["kind"], "platform">,
  owner: string,
  key?: string,
) {
  switch (kind) {
    case "service-config":
      return snapshot.serviceRows.find((row) => row.serviceId === owner);
    case "integration-config":
      return snapshot.integrationRows.find((row) => row.integrationId === owner);
    case "service-secret":
      return snapshot.serviceSecretRows.find((row) => row.serviceId === owner && row.key === key);
    case "integration-secret":
      return snapshot.integrationSecretRows.find(
        (row) => row.integrationId === owner && row.key === key,
      );
  }
}

/** Plan natural keys and version preconditions without touching SQL or retaining any values. */
export function savedRowIntents(
  state: Pick<CandidateState, "rows" | "sourceRows" | "overlay" | "record">,
): RowIntent[] {
  const { rows, sourceRows } = state;
  const platform = state.record.privatePlatformIntent;
  const fixed: RowIntent[] = platform
    ? [
        {
          kind: "platform",
          ownerId: "platform",
          previousRowVersion: platform.expectedDesiredRowVersion,
          state: "present",
        },
      ]
    : [];
  if (platform && !state.record.privateIntegrationReload?.stagedMigration) return fixed;
  if (!rows || !sourceRows) throw Error("Original prospective desired state required");
  if (state.record.privateCoordinatorLifecycle) {
    // The unchanged full desired snapshot is recorded truthfully, without a
    // dummy write, resave, new ciphertext or invented xmin.
    const ordinary = (
      kind: "service-config" | "integration-config",
      values: typeof sourceRows.serviceRows | typeof sourceRows.integrationRows,
    ) =>
      values.map((row) => ({
        kind,
        ownerId: "serviceId" in row ? row.serviceId : row.integrationId,
        previousRowVersion: rowVersion(row),
        state: "present" as const,
      }));
    const secrets = (
      kind: "service-secret" | "integration-secret",
      values: typeof sourceRows.serviceSecretRows | typeof sourceRows.integrationSecretRows,
    ) =>
      values.map((row) => ({
        kind,
        ownerId: "serviceId" in row ? row.serviceId : row.integrationId,
        key: row.key,
        previousRowVersion: rowVersion(row),
        state: "present" as const,
      }));
    const receipts = [
      ...ordinary("service-config", sourceRows.serviceRows),
      ...ordinary("integration-config", sourceRows.integrationRows),
      ...secrets("service-secret", sourceRows.serviceSecretRows),
      ...secrets("integration-secret", sourceRows.integrationSecretRows),
    ];
    if (receipts.length > 512)
      throw Error("Configuration unchanged row receipt capacity unavailable");
    return receipts;
  }
  const seen = new Set<string>();
  const intents: RowIntent[] = [];
  for (const change of state.overlay.changes) {
    if (
      change.kind === "selection" ||
      change.kind === "platform" ||
      change.kind === "integration-binding"
    )
      continue;
    const ownerId = "serviceId" in change ? change.serviceId : change.integrationId;
    const secretKey = "key" in change ? change.key : undefined,
      identity = `${change.kind}:${ownerId}:${secretKey ?? ""}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const source = lookup(sourceRows, change.kind, ownerId, secretKey);
    const desired = lookup(rows, change.kind, ownerId, secretKey);
    if (!source && !desired) continue;
    intents.push({
      kind: change.kind,
      ownerId,
      ...(secretKey ? { key: secretKey } : {}),
      previousRowVersion: source ? rowVersion(source) : null,
      state: desired ? "present" : "absent",
    });
  }
  return [...intents, ...fixed];
}

export function assertRowReceiptBudget(rows: unknown) {
  if (Buffer.byteLength(canonicalJson(rows)) > 65536)
    throw Error("Configuration row receipt capacity unavailable");
}
