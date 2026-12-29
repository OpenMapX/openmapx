import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { remoteBindingSecret as secrets } from "../db/remote-binding-secret-schema";
import { systemSetting } from "../db/schema";
import { activateBinding, declarationDigest, type RemoteBinding } from "./remote-service-binding";
import { decrypt, encrypt, secretAad } from "./secrets";

type State = { generation: string; unreadable: boolean };
type Row = typeof secrets.$inferSelect;
function open(row: Row) {
  return decrypt(row, secretAad.remoteBinding(row.bindingKey, row.generation));
}

// No plaintext survives the check or enters the policy snapshot.
export async function credentialStates(bindings: Iterable<RemoteBinding>, database = db) {
  const keys = Array.from(bindings)
    .filter((b) => b.spec.schemaVersion === 2)
    .map((b) => b.bindingKey);
  const states = new Map<string, State>();
  if (!keys.length) return states;
  const rows = await database.select().from(secrets).where(inArray(secrets.bindingKey, keys));
  for (const row of rows) {
    let unreadable = false;
    try {
      open(row);
    } catch {
      unreadable = true;
    }
    states.set(row.bindingKey, { generation: row.generation, unreadable });
  }
  return states;
}

export function activateCredentials<T>(
  bindings: Map<T, RemoteBinding>,
  states: ReadonlyMap<string, State>,
) {
  for (const [owner, binding] of bindings) {
    const state = states.get(binding.bindingKey);
    if (binding.spec.schemaVersion === 2 && state && !state.unreadable)
      bindings.set(owner, activateBinding(binding, state.generation));
  }
}

export async function readForDispatch(key: string, generation: string, database = db) {
  const [row] = await database
    .select()
    .from(secrets)
    .where(and(eq(secrets.bindingKey, key), eq(secrets.generation, generation)));
  if (!row) throw Error("Remote credential unavailable");
  return open(row);
}

// Serialize with declaration changes and other administrators. A stale page
// cannot replace a rotated credential or create one for an obsolete endpoint.
export async function changeCredential(
  key: string,
  expected: string | null,
  token: string | undefined,
  resolve: (raw: unknown) => Iterable<RemoteBinding>,
  database = db,
) {
  return database.transaction(async (tx) => {
    // Removal remains possible even if an endpoint or installation has
    // disappeared from the live registry. Match the exact vault generation.
    if (token === undefined) {
      if (!expected) return false;
      const removed = await tx
        .delete(secrets)
        .where(and(eq(secrets.bindingKey, key), eq(secrets.generation, expected)))
        .returning({ key: secrets.bindingKey });
      return removed.length === 1;
    }
    const [setting] = await tx
      .select()
      .from(systemSetting)
      .where(eq(systemSetting.key, "dataUse.remoteBindings"))
      .for("update");
    if (!setting) return false;
    const binding = Array.from(resolve(setting.value)).find(
      (candidate) => candidate.bindingKey === key,
    );
    if (binding?.spec.schemaVersion !== 2) return false;
    const [current] = await tx
      .select({ generation: secrets.generation })
      .from(secrets)
      .where(eq(secrets.bindingKey, key))
      .for("update");
    if ((current?.generation ?? null) !== expected) return false;
    const declaration = declarationDigest(binding.spec);
    await tx.delete(secrets).where(eq(secrets.declaration, declaration));
    const generation = randomUUID();
    await tx.insert(secrets).values({
      bindingKey: key,
      extensionId: binding.spec.extensionId,
      integrationId: binding.spec.integrationId,
      setting: binding.spec.setting,
      declaration,
      generation,
      ...encrypt(token, secretAad.remoteBinding(key, generation)),
    });
    return true;
  });
}
