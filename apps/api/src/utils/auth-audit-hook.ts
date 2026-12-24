import type { AuditAction } from "@openmapx/core/api-contracts";
import { currentAccountMutation } from "../account/account-context";
import { writeAuditLog } from "./audit-log";
import { summarizeExternalUrl } from "./safe-log-fields";

// Map plugin endpoint paths to the audit actions they record. Keep keys
// aligned with the route tables of better-auth's `admin` plugin, in
// node_modules/better-auth/dist/plugins/admin/admin.mjs, and of
// @better-auth/oauth-provider, whose client endpoints need an administrator.
const ADMIN_AUDIT_ROUTES: Record<string, { action: AuditAction }> = {
  "/admin/ban-user": { action: "user.ban" },
  "/admin/unban-user": { action: "user.unban" },
  "/admin/impersonate-user": { action: "user.impersonate" },
  "/admin/remove-user": { action: "user.delete" },
  "/admin/create-user": { action: "user.create" },
  "/admin/set-user-password": { action: "user.password.set" },
  "/admin/revoke-user-session": { action: "user.session.revoke" },
  "/admin/revoke-user-sessions": { action: "user.session.revoke_all" },
  "/oauth2/create-client": { action: "oauth_client.create" },
  "/oauth2/update-client": { action: "oauth_client.update" },
  "/oauth2/client/rotate-secret": { action: "oauth_client.secret.rotate" },
  "/oauth2/delete-client": { action: "oauth_client.delete" },
};

interface AdminAuditBody {
  userId?: unknown;
  role?: unknown;
  banReason?: unknown;
  banExpiresIn?: unknown;
  email?: unknown;
  client_id?: unknown;
  update?: unknown;
}

/** The part of an OAuth client that decides who receives its sign-ins. */
interface OAuthClientFields {
  client_id?: unknown;
  client_name?: unknown;
  redirect_uris?: unknown;
}

// Minimal structural view of the better-auth middleware context that the audit
// emitter reads. Declared explicitly so the emitter can be unit-tested with a
// plain object instead of a full better-auth endpoint context.
export interface AdminAuditCtx {
  path: string;
  body?: unknown;
  request?: Parameters<typeof writeAuditLog>[0]["request"];
  context: {
    returned?: unknown;
    session?: { user?: { id?: string | null } | null } | null;
  };
}

function pickString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function oauthClientDetails(client: OAuthClientFields): Record<string, unknown> {
  const name = pickString(client.client_name);
  const { redirect_uris: uris } = client;
  return {
    ...(name ? { name } : {}),
    // The audit log redacts whole addresses; the host still names the recipient.
    ...(Array.isArray(uris)
      ? { redirectUris: uris.map((uri) => summarizeExternalUrl(String(uri))) }
      : {}),
  };
}

// Records an audit log entry for the plugins' user and OAuth client management
// endpoints. The `hooks.after` middleware in auth.ts calls it with the real
// better-auth context; the plugins handle those endpoints internally, so that
// hook is the only seam where they can be observed without forking a plugin.
export async function handleAdminAuditEvent(ctx: AdminAuditCtx): Promise<void> {
  if (ctx.path === "/admin/set-user-password" && currentAccountMutation()?.action === "password")
    return;
  const route = ADMIN_AUDIT_ROUTES[ctx.path];
  if (!route) return;

  // Only audit successful operations. better-auth populates `context.returned`
  // for normal returns; thrown APIErrors do not reach here.
  const returned = ctx.context.returned;
  if (returned instanceof Error) return;

  const session = ctx.context.session;
  const actorId = session?.user?.id ?? null;

  const body = (ctx.body ?? {}) as AdminAuditBody;
  // The deletion receipt lives in the pseudonymous erasure journal. Retaining
  // the raw deleted user id here would recreate personal data after cleanup.
  let targetId = route.action === "user.delete" ? null : (pickString(body.userId) ?? null);

  const details: Record<string, unknown> = {};
  if (route.action === "user.ban") {
    const reason = pickString(body.banReason);
    if (reason) details.reason = reason;
    if (typeof body.banExpiresIn === "number") {
      details.expiresIn = body.banExpiresIn;
    }
  } else if (route.action === "user.create") {
    const email = pickString(body.email);
    if (email) details.email = email;
    const role = pickString(body.role);
    if (role) details.role = role;
  } else if (route.action === "oauth_client.create") {
    const created = (returned ?? {}) as OAuthClientFields;
    targetId = pickString(created.client_id) ?? null;
    Object.assign(details, oauthClientDetails(created));
  } else if (route.action.startsWith("oauth_client.")) {
    targetId = pickString(body.client_id) ?? null;
    Object.assign(details, oauthClientDetails((body.update ?? {}) as OAuthClientFields));
  }

  await writeAuditLog({
    actorId,
    targetId,
    action: route.action,
    details: Object.keys(details).length > 0 ? details : null,
    request: ctx.request,
  });
}
