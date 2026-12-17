import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DATABASE_ROLE_NAME_PATTERN } from "@openmapx/extension-contracts/grants";
import {
  MAX_DATABASE_ROLE_SCHEMAS,
  MAX_DATABASE_ROLE_SEARCH_PATH,
  planDatabaseRoles,
} from "@openmapx/extension-contracts/service";
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";
import { atomicWrite } from "../release-files";
import { agentStatePaths } from "./agent-state";
import { loadRecordedCommunityServices } from "./community-repository-records";
import type { ServiceManifest } from "./types";

/** The role helper's path in the PostGIS container. */
export const EXTENSION_ROLES_HELPER = "/usr/local/bin/openmapx-extension-roles";
/** How long the helper may take to inspect or provision one role. */
export const EXTENSION_ROLE_PROVISION_TIMEOUT_MS = 30_000;
/** How long the helper may take to remove one role with its schemas. */
export const EXTENSION_ROLE_REMOVE_TIMEOUT_MS = 9 * 60_000;

/** Runs `/usr/local/bin/openmapx-extension-roles <args>` in the database container and resolves with its stdout. */
export interface ExtensionRoleHelper {
  run(args: readonly string[], options?: { stdin?: string; timeoutMs?: number }): Promise<string>;
}

export type RefusedDatabaseRole = { role: string; reason: "foreign-owner" | "invalid" };
/**
 * A role a removal left in place. `busy`: another session (a backup's dump,
 * say) held a lock on its objects for the helper's whole wait, and nothing
 * was changed. `elsewhere`: the role still owns objects in another database
 * (the previous database a restore kept), and nothing was changed.
 */
export type RefusedDatabaseRoleRemoval = {
  role: string;
  reason: RefusedDatabaseRole["reason"] | "busy" | "elsewhere";
};

const MAX_STATE_FILE_BYTES = 4096;
const roleName = z.string().regex(DATABASE_ROLE_NAME_PATTERN);
const schemaName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const roleStateSchema = z.strictObject({
  version: z.literal(1),
  role: roleName,
  extensionId: z.string().max(48).regex(COMPONENT_ID_PATTERN),
  password: z.string().regex(/^[a-f0-9]{64}$/),
  schemas: z.array(schemaName).max(MAX_DATABASE_ROLE_SCHEMAS),
  searchPath: z.array(schemaName).max(MAX_DATABASE_ROLE_SEARCH_PATH),
  provisionedAt: z.iso.datetime(),
  // Present only between writing the password and the helper's answer.
  pending: z.literal(true).optional(),
  createdHere: z.boolean().optional(),
});
type RoleState = z.infer<typeof roleStateSchema>;
export const roleGrantSchema = roleStateSchema.pick({
  role: true,
  schemas: true,
  searchPath: true,
});

/** A retained role no longer has a checkout to reprovision its grants from. */
export function recordedRoleGrant(infraDir: string, extensionId: string, role: string) {
  const state = readRoleState(statePath(infraDir, role), effectiveUid());
  if (!state) return null;
  if (state.extensionId !== extensionId || state.role !== role || state.pending)
    throw Error("Cannot establish previous extension database grants");
  const { schemas, searchPath } = state;
  return { role, schemas, searchPath };
}

const SCRAM_ITERATIONS = 4096;

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for a password (RFC 7677, in
 * PostgreSQL's `rolpassword` form). `ALTER ROLE ... PASSWORD` accepts it in
 * place of the password, so the password itself never reaches the server, its
 * log or its statistics. A password of hexadecimal digits is its own SASLprep
 * form.
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(16)): string {
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

function stateDirectory(infraDir: string): string {
  return agentStatePaths(infraDir).extensionDatabase;
}

function statePath(infraDir: string, role: string): string {
  return join(stateDirectory(infraDir), `${roleName.parse(role)}.json`);
}

/** The file the agent keeps a role's state in, to name it in a message. */
export function provisionedRoleStateFile(infraDir: string, role: string): string {
  return statePath(infraDir, role);
}

/** A role's state file, or null when it has none. Refuses one the agent did not write. */
function readRoleState(path: string, uid: number): RoleState | null {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Extension database state unavailable");
  }
  try {
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile() ||
      metadata.uid !== uid ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.size > MAX_STATE_FILE_BYTES
    )
      throw new Error("Extension database state unavailable");
    return roleStateSchema.parse(JSON.parse(readFileSync(descriptor, "utf8")));
  } catch {
    throw new Error("Extension database state unavailable");
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The password of a role provisioning finished for this extension, or null
 * when it has no state file, an unfinished one or one of another extension.
 * Readable only where the agent's state is: the agent and the host CLI.
 */
export function readProvisionedRolePassword(
  infraDir: string,
  role: string,
  extensionId: string,
): string | null {
  const state = readRoleState(statePath(infraDir, role), effectiveUid());
  return state && !state.pending && state.extensionId === extensionId ? state.password : null;
}

function writeRoleState(infraDir: string, state: RoleState): void {
  const directory = stateDirectory(infraDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || (metadata.mode & 0o077) !== 0)
    throw new Error("Extension database state unavailable");
  atomicWrite(statePath(infraDir, state.role), `${JSON.stringify(roleStateSchema.parse(state))}\n`);
}

function deleteRoleState(infraDir: string, role: string): void {
  try {
    unlinkSync(statePath(infraDir, role));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function effectiveUid(): number {
  return process.geteuid?.() ?? 0;
}

type Inspection =
  | { state: "absent" }
  | { state: "tagged"; extensionId: string }
  | { state: "foreign" }
  | { state: "invalid" };

const TAG = /^openmapx:extension=([a-z0-9]+(?:-[a-z0-9]+)*);schemas=[a-z0-9_,]*$/;

export function parseRoleInspection(stdout: string): Inspection {
  const [answer, tag] = stdout.split("\n");
  if (answer === "absent") return { state: "absent" };
  if (answer === "untagged") return { state: "foreign" };
  if (answer === "invalid") return { state: "invalid" };
  if (answer === "tagged") {
    const match = TAG.exec(tag ?? "");
    return match ? { state: "tagged", extensionId: match[1] as string } : { state: "foreign" };
  }
  throw new Error("The database role helper gave an unknown answer");
}

/**
 * The manifests of an extension's recorded services, each holding only the
 * database roles its installation approved.
 */
function approvedDatabaseRequests(rootDir: string, extensionId: string): ServiceManifest[] {
  return loadRecordedCommunityServices(rootDir)
    .map((entry) => entry.service)
    .filter((service) => service.extension?.id === extensionId)
    .map((service) => {
      const approved = new Set<string>(service.extension?.approvedGrants ?? []);
      const roles = (service.manifest.requests?.database?.roles ?? []).filter((role) =>
        approved.has(`database-role:${role.name}`),
      );
      const { database: _all, ...requests } = service.manifest.requests ?? {};
      return {
        ...service.manifest,
        requests: roles.length ? { ...requests, database: { roles } } : requests,
      };
    });
}

/**
 * Creates or updates the database roles an extension's installation approved,
 * each tagged with the extension, and keeps each role's password in the
 * agent's state. The agent's `extensionDatabase.provision` runs this; no
 * restore provisions roles yet, so a whole-instance restore onto a new host
 * lacks them.
 *
 * A password is generated only for a role without a state file and is written
 * before the role is provisioned, so an interrupted run that resumes uses the
 * same password, and reports the role as created again when it created it.
 */
export async function provisionExtensionDatabaseRoles(
  infraDir: string,
  extensionId: string,
  helper: ExtensionRoleHelper,
): Promise<{
  roles: Array<{ name: string; created: boolean; schemas: string[] }>;
  refused: RefusedDatabaseRole[];
}> {
  const rootDir = resolve(infraDir, "..", "..");
  const { roles, problems } = planDatabaseRoles(approvedDatabaseRequests(rootDir, extensionId));
  if (problems.length > 0) {
    throw new Error(
      `The database roles of extension "${extensionId}" cannot be provisioned: ${problems.join("; ")}`,
    );
  }
  return provisionRoles(infraDir, extensionId, helper, roles);
}

export async function restoreRoleGrants(
  infraDir: string,
  extensionId: string,
  helper: ExtensionRoleHelper,
  grants: z.infer<typeof roleGrantSchema>[],
) {
  const roles = grants.map((grant) => {
    const { role, schemas, searchPath } = roleGrantSchema.parse(grant);
    if (readRoleState(statePath(infraDir, role), effectiveUid())?.extensionId !== extensionId)
      throw Error("Missing extension database role state");
    return { name: role, createSchemas: schemas, searchPath };
  });
  return provisionRoles(infraDir, extensionId, helper, roles);
}

async function provisionRoles(
  infraDir: string,
  extensionId: string,
  helper: ExtensionRoleHelper,
  roles: { name: string; createSchemas: string[]; searchPath: string[] }[],
): ReturnType<typeof provisionExtensionDatabaseRoles> {
  if (roles.length === 0) return { roles: [], refused: [] };

  const inspections = new Map<string, Inspection>();
  const refused: RefusedDatabaseRole[] = [];
  for (const role of roles) {
    const inspection = parseRoleInspection(
      await helper.run(["inspect", role.name], { timeoutMs: EXTENSION_ROLE_PROVISION_TIMEOUT_MS }),
    );
    inspections.set(role.name, inspection);
    if (inspection.state === "invalid") refused.push({ role: role.name, reason: "invalid" });
    else if (
      inspection.state === "foreign" ||
      (inspection.state === "tagged" && inspection.extensionId !== extensionId)
    )
      refused.push({ role: role.name, reason: "foreign-owner" });
  }
  // Nothing is written or provisioned while any role belongs to someone else.
  if (refused.length > 0) return { roles: [], refused };

  const uid = effectiveUid();
  const provisioned: Array<{ name: string; created: boolean; schemas: string[] }> = [];
  for (const role of roles) {
    const path = statePath(infraDir, role.name);
    const existing = readRoleState(path, uid);
    if (existing && existing.extensionId !== extensionId)
      throw new Error("Extension database state unavailable");
    const createdHere = existing?.pending
      ? existing.createdHere === true
      : inspections.get(role.name)?.state === "absent";
    const state: RoleState = {
      version: 1,
      role: role.name,
      extensionId,
      password: existing?.password ?? randomBytes(32).toString("hex"),
      schemas: role.createSchemas,
      searchPath: role.searchPath,
      provisionedAt: new Date().toISOString(),
    };
    writeRoleState(infraDir, { ...state, pending: true, createdHere });
    const [answer] = (
      await helper.run(
        [
          "provision",
          role.name,
          extensionId,
          role.createSchemas.length ? role.createSchemas.join(",") : "-",
          role.searchPath.join(","),
        ],
        {
          stdin: `${scramSha256Verifier(state.password)}\n`,
          timeoutMs: EXTENSION_ROLE_PROVISION_TIMEOUT_MS,
        },
      )
    ).split("\n");
    if (answer === "foreign" || answer === "invalid") {
      // Someone else took the role since it was inspected: forget a password
      // this run made up, and leave what was provisioned before.
      if (!existing) deleteRoleState(infraDir, role.name);
      return {
        roles: provisioned,
        refused: [{ role: role.name, reason: answer === "foreign" ? "foreign-owner" : "invalid" }],
      };
    }
    if (answer !== "created" && answer !== "updated")
      throw new Error("The database role helper gave an unknown answer");
    writeRoleState(infraDir, state);
    provisioned.push({ name: role.name, created: createdHere, schemas: role.createSchemas });
  }
  return { roles: provisioned, refused: [] };
}

/** A role's state file, or `"unreadable"` for one the agent cannot trust. */
function tryReadRoleState(path: string, uid: number): RoleState | null | "unreadable" {
  try {
    return readRoleState(path, uid);
  } catch {
    return "unreadable";
  }
}

/**
 * The roles the agent's state records for an extension, sorted by name. A
 * state file that cannot be read names no extension, so the database's tag
 * decides: one tagged for this extension is reported as unreadable, any
 * other is left to its own extension's removal.
 */
async function recordedRoles(
  infraDir: string,
  extensionId: string,
  uid: number,
  helper: ExtensionRoleHelper,
): Promise<{ roles: string[]; unreadable: string[] }> {
  let names: string[];
  try {
    names = readdirSync(stateDirectory(infraDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { roles: [], unreadable: [] };
    throw error;
  }
  const roles: string[] = [];
  const unreadable: string[] = [];
  const candidates = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .filter((role) => roleName.safeParse(role).success)
    .sort();
  for (const role of candidates) {
    const state = tryReadRoleState(statePath(infraDir, role), uid);
    if (state === "unreadable") {
      const inspection = parseRoleInspection(
        await helper.run(["inspect", role], { timeoutMs: EXTENSION_ROLE_PROVISION_TIMEOUT_MS }),
      );
      if (inspection.state === "tagged" && inspection.extensionId === extensionId)
        unreadable.push(role);
    } else if (state?.extensionId === extensionId) {
      roles.push(role);
    }
  }
  return { roles, unreadable };
}

/**
 * Drops an extension's database roles and the schemas they own. Without
 * `roles` it drops the roles the agent's state records for the extension; with
 * them, exactly those, whatever the state holds. The helper's tag check is the
 * authority: a role another extension owns, or none, is refused. A role of
 * this extension whose state file cannot be read is refused as `invalid` and
 * kept, with its file, while the others are removed; another extension's
 * unreadable file never stops this removal.
 */
export async function removeExtensionDatabaseRoles(
  infraDir: string,
  request: { extensionId: string; roles?: readonly string[] },
  helper: ExtensionRoleHelper,
  uid: number = effectiveUid(),
): Promise<{
  removedRoles: string[];
  removedSchemas: string[];
  refused: RefusedDatabaseRoleRemoval[];
}> {
  const result = {
    removedRoles: [] as string[],
    removedSchemas: [] as string[],
    refused: [] as RefusedDatabaseRoleRemoval[],
  };
  let roles: string[];
  if (request.roles) {
    roles = [...new Set(request.roles.map((role) => roleName.parse(role)))];
  } else {
    const recorded = await recordedRoles(infraDir, request.extensionId, uid, helper);
    roles = recorded.roles;
    for (const role of recorded.unreadable) result.refused.push({ role, reason: "invalid" });
  }
  // A state file is forgotten only when it is this extension's; one that
  // cannot be read is kept for the operator.
  const forget = (role: string) => {
    const state = tryReadRoleState(statePath(infraDir, role), uid);
    if (state !== "unreadable" && state?.extensionId === request.extensionId)
      deleteRoleState(infraDir, role);
  };
  for (const role of roles) {
    const [answer, ...schemas] = (
      await helper.run(["remove", role, request.extensionId], {
        timeoutMs: EXTENSION_ROLE_REMOVE_TIMEOUT_MS,
      })
    )
      .split("\n")
      .filter((line) => line !== "");
    if (answer === "removed") {
      result.removedRoles.push(role);
      result.removedSchemas.push(...schemas.map((schema) => schemaName.parse(schema)));
      forget(role);
    } else if (answer === "absent") {
      forget(role);
    } else if (answer === "foreign" || answer === "invalid") {
      result.refused.push({ role, reason: answer === "foreign" ? "foreign-owner" : "invalid" });
    } else if (answer === "busy" || answer === "elsewhere") {
      result.refused.push({ role, reason: answer });
    } else {
      throw new Error("The database role helper gave an unknown answer");
    }
  }
  return result;
}
