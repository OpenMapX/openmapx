import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fsyncSync,
  lstatSync,
  openSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { BACKUP_HELPER_IMAGE_PATTERN } from "../lib/backup-helper-image";
import { databaseClientExec } from "../lib/database-session";
import { assertCliExecutionAvailable, cliProcessOptions } from "../lib/execution-deadline";
import { ensureHostImages } from "../lib/image-acquisition";
import { ARCHIVE_VOLUME_SCRIPT } from "../lib/volume-restore";

export interface BackupComposeContext {
  readonly composeArgs: readonly string[];
  readonly cwd: string;
}

/** A remote archive writer may still hold the directory; don't remove it. */
export class BackupWriterUnresolvedError extends Error {}

// Only the job created here is signalled. Closing the Docker transport's stdin
// also cancels it when the client receives the CLI's process-group signal.
const PG_SUPERVISOR = String.raw`token=$1
shift
set -m
finish() {
  printf '\n%s DONE %s\n' "$token" "$1" >&2
  exit "$1"
}
cancel() {
  trap '' TERM INT HUP
  kill -TERM %1 2>/dev/null || :
  for ((i=0; i<20; i++)); do
    [[ -z "$(jobs -pr)" ]] && break
    sleep 0.05
  done
  kill -KILL %1 2>/dev/null || :
  wait "$owned" 2>/dev/null || :
  finish 130
}
trap cancel TERM INT HUP
"$@" </dev/null &
owned=$!
while [[ -n "$(jobs -pr)" ]]; do
  IFS= read -r -t 0.1 unused
  state=$?
  if ((state != 0 && state <= 128)); then cancel; fi
done
wait "$owned"
finish "$?"
`;

/** The service whose database holds the platform's data, data-manager's among it. */
const PLATFORM_DATABASE_SERVICE = "postgis";

const SEARCH_SCHEMAS = ["osm_search", "notable_places", "overture_places"];

// Routine restores start with no publication. Drop entire generated schemas,
// including attached partitions, and leave the migrated tracking tables empty.
// Keep user choices, job history and configuration fences in data_manager.
const ROUTINE_EXCLUSIONS = [
  ...[...SEARCH_SCHEMAS, "ambient_places", "overture_embeddings"].flatMap((schema) =>
    ["", "__staging", "__previous"].map((suffix) => `--exclude-schema=${schema}${suffix}`),
  ),
  ...[
    "feed_state",
    "overture_release",
    "offline_package_job",
    "offline_package_job_owner",
    "offline_package_artifact_reference",
  ].map((table) => `--exclude-table-data=data_manager.${table}`),
];

// A rollback swaps the entire database back onto the same host. Preserve
// published data, omitting only build scratch, replaced copies and cache rows.
const ROLLBACK_EXCLUSIONS = [
  ...SEARCH_SCHEMAS.flatMap((schema) => [
    `--exclude-schema=${schema}__staging`,
    `--exclude-schema=${schema}__previous`,
  ]),
  ...[
    "overture_places.osm_pois__staging",
    "overture_places.osm_pois__previous",
    "overture_places.poi_conflation_link__previous",
    "overture_places.poi_conflation_proposal",
    "ambient_places.candidate_*",
  ].map((table) => `--exclude-table=${table}`),
  ...[
    "overture_places.poi_conflation_candidate",
    "overture_places.poi_conflation_component",
    "overture_places.poi_conflation_link_next",
    "overture_embeddings.*",
  ].map((table) => `--exclude-table-data=${table}`),
];

// Every restore requires a fresh sign-in and JWT signing key. Linked provider
// tokens stay encrypted in account and need the recovery kit's BETTER_AUTH_SECRET.
const SIGN_IN_EXCLUSIONS = [
  "public.session",
  "public.session_auth_assurance",
  "public.verification",
  "public.mobile_auth_handoff",
  "public.oauth_access_token",
  "public.oauth_refresh_token",
  "public.jwks",
].map((table) => `--exclude-table-data=${table}`);

/**
 * The `pg_dump` command for a service's database. Owners and grants stay in
 * the archive: the platform database separates the API's and data-manager's
 * roles, and a restore must keep them. The custom format compresses itself
 * and can be restored entry by entry, each table by its owner.
 */
function pgDumpCommand(
  serviceId: string,
  user: string,
  database: string,
  purpose: coreServices.BackupPurpose,
): string[] {
  const rollback = purpose === "pre-update" || purpose === "pre-extension-update";
  const exclusions = rollback ? ROLLBACK_EXCLUSIONS : ROUTINE_EXCLUSIONS;
  return [
    "pg_dump",
    "--format=custom",
    ...(serviceId === PLATFORM_DATABASE_SERVICE ? [...exclusions, ...SIGN_IN_EXCLUSIONS] : []),
    "-U",
    user,
    database,
  ];
}

/** Stream a custom-format archive without buffering it; client exit alone is not a dump receipt. */
export async function pgDumpToFile(
  ctx: BackupComposeContext,
  serviceId: string,
  user: string,
  database: string,
  outFile: string,
  purpose: coreServices.BackupPurpose,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const {
    timeout: _timeout,
    cancelSignal,
    forceKillAfterDelay: _forceKill,
    ...options
  } = cliProcessOptions();
  const effectiveSignal = cancelSignal ? AbortSignal.any([signal, cancelSignal]) : signal;
  effectiveSignal.throwIfAborted();
  assertCliExecutionAvailable();
  const token = randomBytes(16).toString("hex");
  const sub = execa(
    "docker",
    [
      ...ctx.composeArgs,
      ...databaseClientExec(serviceId),
      "bash",
      "-c",
      PG_SUPERVISOR,
      "openmapx-backup-pg-dump",
      token,
      ...pgDumpCommand(serviceId, user, database, purpose),
    ],
    {
      ...options,
      cwd: ctx.cwd,
      env: coreServices.composeEnvironment(),
      extendEnv: false,
      reject: false,
      buffer: false,
      stdin: "pipe",
    },
  );
  let tail = Buffer.alloc(0);
  let line = "";
  let oversized = false;
  let protocolError = false;
  const completions: number[] = [];
  const decoder = new StringDecoder("utf8");
  sub.stderr?.on("data", (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk]).subarray(-8192);
    for (const character of decoder.write(chunk)) {
      if (character === "\n") {
        if (!oversized && line.startsWith(`${token} DONE `)) {
          const status = line.slice(token.length + 6);
          if (/^\d{1,3}$/.test(status) && Number(status) <= 255) {
            if (completions.length < 2) completions.push(Number(status));
          } else protocolError = true;
        }
        line = "";
        oversized = false;
      } else if (!oversized) {
        line += character;
        if (line.length > 512) {
          if (line.startsWith(`${token} DONE `)) protocolError = true;
          line = "";
          oversized = true;
        }
      }
    }
  });
  const timers: ReturnType<typeof setTimeout>[] = [];
  let cancellation: unknown;
  const cancel = (reason: unknown) => {
    if (cancellation !== undefined) return;
    cancellation = reason ?? Error("Backup interrupted");
    sub.stdin?.end();
    for (const [delay, killSignal] of [
      [250, "SIGTERM"],
      [500, "SIGKILL"],
    ] as const) {
      const timer = setTimeout(() => {
        if (sub.nodeChildProcess.exitCode === null && sub.nodeChildProcess.signalCode === null)
          sub.kill(killSignal);
      }, delay);
      timer.unref();
      timers.push(timer);
    }
  };
  const abort = () => cancel(effectiveSignal.reason);
  sub.stdin?.on("error", () => {
    // A group signal may close the client before we end its stdin.
  });
  effectiveSignal.addEventListener("abort", abort, { once: true });
  if (effectiveSignal.aborted) abort();
  // Keep stderr parsing and cancellation live until both streams and client settle.
  const transfer = sub.stdout
    ? pipeline(sub.stdout, createWriteStream(outFile, { mode: 0o600 })).catch((error: unknown) => {
        cancel(error);
        throw error;
      })
    : Promise.reject(Error("pg_dump subprocess has no stdout stream"));
  try {
    const [processResult, streamResult] = await Promise.allSettled([sub, transfer]);
    if (cancellation !== undefined) throw cancellation;
    if (streamResult.status === "rejected") throw streamResult.reason;
    if (processResult.status === "rejected") throw processResult.reason;
    const result = processResult.value;
    if (completions.length === 0 && [126, 127].includes(result.exitCode ?? -1))
      throw Error(`Bash unavailable in ${serviceId} image; pg_dump backups require Bash`);
    if (protocolError || completions.length !== 1)
      throw Error(
        `pg_dump completion is unconfirmed for ${serviceId} (exit ${result.exitCode ?? "unknown"}): ${tail.toString("utf8")}`,
      );
    if (result.failed || result.exitCode !== 0 || completions[0] !== 0)
      throw Error(`pg_dump failed for ${serviceId}: ${tail.toString("utf8")}`);
    effectiveSignal.throwIfAborted();
    assertCliExecutionAvailable();
  } finally {
    sub.stdin?.end();
    effectiveSignal.removeEventListener("abort", abort);
    for (const timer of timers) clearTimeout(timer);
  }
}

/**
 * Reads a closed archive once, feeding its bytes both to SHA-256 and to a
 * gunzip whose output is discarded: the digest the manifest records, and
 * proof that the gzip stream is whole.
 */
async function hashAndCheckArchive(
  path: string,
  fileName: string,
): Promise<{ sizeBytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let gzipFailed = false;
  const gunzip = createGunzip();
  gunzip.once("error", () => {
    gzipFailed = true;
  });
  try {
    await pipeline(
      createReadStream(path),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          sizeBytes += chunk.length;
          callback(null, chunk);
        },
      }),
      gunzip,
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      }),
    );
  } catch (error) {
    if (gzipFailed) throw Error(`Archive ${fileName} failed its gzip check`, { cause: error });
    throw error;
  }
  if (sizeBytes === 0) throw Error(`Archive ${fileName} failed its gzip check`);
  return { sizeBytes, sha256: hash.digest("hex") };
}

/**
 * Each archive has a dedicated helper, never a service-container identity.
 * The helper (the pinned CLI image, as root so it reads every file, without
 * network) only writes the archive to its standard output; this process
 * creates the file as its own user, so the CLI's readers that require the
 * backups directory owner accept it.
 */
export async function tarVolumeToFile(
  volumeName: string,
  backupDir: string,
  fileName: string,
  signal: AbortSignal,
  options: { helperImage: string },
): Promise<{ sizeBytes: number; sha256: string }> {
  if (!BACKUP_HELPER_IMAGE_PATTERN.test(options.helperImage))
    throw Error("The archive helper image is not pinned");
  const processOptions = cliProcessOptions();
  const effectiveSignal = processOptions.cancelSignal
    ? AbortSignal.any([signal, processOptions.cancelSignal])
    : signal;
  effectiveSignal.throwIfAborted();
  // An image id or the launcher's own image: present, or refused before the file exists.
  await ensureHostImages([options.helperImage], { signal: effectiveSignal });
  const output = join(backupDir, fileName);
  const descriptor = openSync(
    output,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  let open = true;
  const closeDescriptor = () => {
    if (!open) return;
    open = false;
    closeSync(descriptor);
  };
  const nonce = randomUUID();
  // The non-hex prefix prevents Docker interpreting a missing name as an ID prefix.
  const name = `openmapx-backup-tar-${nonce}`;
  const label = `openmapx.backup-writer=${nonce}`;
  let cancelledAt: number | undefined;
  const abort = () => {
    cancelledAt ??= Date.now();
  };
  effectiveSignal.addEventListener("abort", abort, { once: true });
  // A failed write stops the helper as a cancellation would.
  const writeFailure = new AbortController();
  const sub = execa(
    "docker",
    [
      "run",
      coreServices.NO_PULL_FLAG,
      "--rm",
      "--init",
      "--user",
      "0:0",
      "--network",
      "none",
      "--name",
      name,
      "--label",
      label,
      "--entrypoint",
      "sh",
      "-v",
      `${volumeName}:/source:ro`,
      options.helperImage,
      "-c",
      ARCHIVE_VOLUME_SCRIPT,
    ],
    {
      ...processOptions,
      cancelSignal: AbortSignal.any([effectiveSignal, writeFailure.signal]),
      forceKillAfterDelay: 500,
      reject: false,
      buffer: false,
    },
  );
  let tail = Buffer.alloc(0);
  sub.stderr?.on("data", (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk]).subarray(-8192);
  });
  const transfer = sub.stdout
    ? pipeline(sub.stdout, createWriteStream(output, { fd: descriptor, autoClose: false })).catch(
        (error: unknown) => {
          writeFailure.abort(error);
          throw error;
        },
      )
    : Promise.reject(Error("tar helper has no stdout stream"));
  try {
    const [processResult, streamResult] = await Promise.allSettled([sub, transfer]);
    if (effectiveSignal.aborted) throw effectiveSignal.reason;
    if (streamResult.status === "rejected") throw streamResult.reason;
    if (processResult.status === "rejected") throw processResult.reason;
    const result = processResult.value;
    if (result.failed || result.exitCode !== 0) {
      if (tail.toString("utf8").includes("docker-init"))
        throw Error("Docker init is unavailable; tar backups require docker-init");
      throw Error(`tar of volume ${volumeName} failed: ${tail.toString("utf8")}`);
    }
    fsyncSync(descriptor);
    closeDescriptor();
    const stat = lstatSync(output);
    if (!stat.isFile() || stat.nlink !== 1)
      throw Error(`tar of volume ${volumeName} did not create ${fileName}`);
    const archive = await hashAndCheckArchive(output, fileName);
    effectiveSignal.throwIfAborted();
    assertCliExecutionAvailable();
    return archive;
  } catch (error) {
    try {
      closeDescriptor();
    } catch {
      /* the partial file is handled below */
    }
    // The run client is reaped before removal, so it cannot send a later start.
    // A late create can leave only an inactive container with our unique label.
    const deadline = (cancelledAt ?? Date.now()) + 2000;
    const quiesce = async (args: string[]) => {
      const remaining = deadline - Date.now();
      if (remaining <= 50) throw Error("Backup cleanup budget elapsed");
      return execa("docker", args, {
        env: processOptions.env,
        timeout: Math.min(750, remaining - 50),
        forceKillAfterDelay: 50,
        reject: false,
        maxBuffer: 8192,
      });
    };
    let absent = false;
    for (let attempt = 0; attempt < 2 && !absent; attempt++) {
      try {
        await quiesce(["rm", "--force", name]);
        const observed = await quiesce(["ps", "-aq", "--filter", `label=${label}`]);
        absent = !observed.failed && observed.exitCode === 0 && observed.stdout.trim() === "";
      } catch {
        // One retry is still bounded by the same original cleanup deadline.
      }
    }
    if (!absent)
      throw new BackupWriterUnresolvedError(
        `Backup writer shutdown is unconfirmed; preserve partial files and inspect label ${label}`,
        { cause: error },
      );
    // This process created the file and its writer is gone.
    rmSync(output, { force: true });
    throw error;
  } finally {
    effectiveSignal.removeEventListener("abort", abort);
  }
}
