import { ACTIVE_REQUEST_STATUSES, TERMINAL_REQUEST_STATUSES } from "@openmapx/core/privacy";
import { and, inArray, sql } from "drizzle-orm";
import { db as defaultDb } from "../db/index.js";
import { PRIVACY_ADMIN_NOTIFICATION_TEMPLATES } from "../db/privacy-schema.js";
import { dataSubjectRequest } from "../db/schema.js";
import { retentionDays } from "../services/retention-settings.js";
import { unresolvedAccount, withPreservationRetentionLock } from "./preservation.js";

/**
 * Delete closed case records once the configured case retention has passed.
 * A closed case stays while the same account has another active request, so
 * its history remains available to that request's export. It also stays while
 * a staff member who acted on it, or was alerted about it, has an active
 * request: that export lists the staff member's handling of the case.
 */
export async function runPrivacyDatabaseCleanup(input: {
  database?: typeof defaultDb;
  now?: Date;
}): Promise<{ cases: number }> {
  const database = input.database ?? defaultDb;
  const now = input.now ?? new Date();
  const caseCutoff = new Date(
    now.getTime() - (await retentionDays("privacyCase", { database })) * 86_400_000,
  );
  const deleted = await withPreservationRetentionLock(database, (tx) =>
    tx
      .delete(dataSubjectRequest)
      .where(
        and(
          inArray(dataSubjectRequest.status, [...TERMINAL_REQUEST_STATUSES]),
          sql`coalesce(${dataSubjectRequest.closedAt}, ${dataSubjectRequest.updatedAt}) < ${caseCutoff.toISOString()}`,
          sql`not exists (select 1 from data_subject_request active where active.id <> ${dataSubjectRequest.id} and active.status in (${sql.join(
            ACTIVE_REQUEST_STATUSES.map((status) => sql`${status}`),
            sql`, `,
          )}) and (${unresolvedAccount("active")} or coalesce(active.user_id, active.preservation_user_id) = coalesce(${dataSubjectRequest.userId}, ${dataSubjectRequest.preservationUserId})))`,
          sql`not exists (select 1 from data_subject_request handler_request where handler_request.status in (${sql.join(
            ACTIVE_REQUEST_STATUSES.map((status) => sql`${status}`),
            sql`, `,
          )}) and (${unresolvedAccount("handler_request")} or exists (select 1 from data_subject_request_event handled where handled.request_id = ${dataSubjectRequest.id} and handled.actor_kind = 'admin' and handled.actor_user_id = coalesce(handler_request.user_id, handler_request.preservation_user_id)) or exists (select 1 from data_subject_request_notification alert where alert.request_id = ${dataSubjectRequest.id} and alert.template in (${sql.join(
            PRIVACY_ADMIN_NOTIFICATION_TEMPLATES.map((template) => sql`${template}`),
            sql`, `,
          )}) and alert.recipient_user_id = coalesce(handler_request.user_id, handler_request.preservation_user_id))))`,
        ),
      )
      .returning({ id: dataSubjectRequest.id }),
  );
  return { cases: deleted.length };
}
