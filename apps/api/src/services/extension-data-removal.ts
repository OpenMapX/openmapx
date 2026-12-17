import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { sql } from "../db";
import * as schema from "../db/schema";
import {
  capabilityBinding,
  extensionSetting,
  integrationConfig,
  integrationSecret,
  serviceConfig,
  serviceSecret,
} from "../db/schema";
import { removeIntegrationData } from "../extension-migrations";
import { releaseNameClaims } from "./extension-name-claims";
import { deleteExtensionSettings } from "./extension-settings";

export function extensionDataDatabase(client: Pick<Sql, "unsafe">) {
  // A postgres.js transaction answers the queries Drizzle sends like the
  // pool does. Drizzle also sets its type parsers on the client's options,
  // which the transaction shares with the pool but does not expose.
  return drizzle(Object.assign(client, { options: sql.options }) as unknown as Sql, {
    schema,
  });
}
export async function purgeExtensionRows(
  tx: ReturnType<typeof extensionDataDatabase>,
  client: Pick<Sql, "unsafe">,
  extensionId: string,
  integrations: string[],
) {
  // DROP SCHEMA IF EXISTS ... CASCADE can emit notices for both absent and
  // populated schemas. postgres.js prints them to the host command's JSON stdout.
  await client.unsafe("SET LOCAL client_min_messages = ERROR");
  const afterCommit: Array<() => Promise<void>> = [];
  for (const integrationId of integrations) {
    const result = await removeIntegrationData(client, integrationId);
    afterCommit.push(result.afterCommit);
  }
  // Counted so the summary names only what there was: a removal that finds
  // nothing left, as a resumed or repeated one does, says so.
  let storedRows = 0;
  for (const table of [
    serviceConfig,
    serviceSecret,
    integrationConfig,
    integrationSecret,
    capabilityBinding,
  ])
    storedRows += (
      await tx
        .delete(table)
        .where(eq(table.ownerExtensionId, extensionId))
        .returning({ owner: table.ownerExtensionId })
    ).length;
  storedRows += (
    await tx
      .select({ key: extensionSetting.key })
      .from(extensionSetting)
      .where(eq(extensionSetting.extensionId, extensionId))
      .limit(1)
  ).length;
  await deleteExtensionSettings(tx, extensionId);
  await releaseNameClaims(tx, extensionId);
  return { afterCommit, storedRows };
}
