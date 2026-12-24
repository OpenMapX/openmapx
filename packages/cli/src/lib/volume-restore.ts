import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import type { BackupVolumeComponent } from "./backup-common";
import { cliProcessOptions } from "./execution-deadline";
import { ensureHostImages } from "./image-acquisition";

/** The script's answer when it failed with every volume still holding what it held before. */
export const VOLUMES_UNCHANGED_EXIT_CODE = 10;

/** The script's first line of output, which tells a helper that failed from one that never ran. */
export const VOLUME_RESTORE_STARTED = "volume-restore-started";

/** Holds the unpacked archive until it replaces the contents of the volume. */
const STAGED = ".openmapx-restore";
/** Holds the old contents, only while they are being replaced. */
const REPLACED = ".openmapx-replaced";

/**
 * Replaces the contents of the volumes at `/target/1`, `/target/2`, … by the
 * archives of `/backup` named as arguments, in that order.
 *
 * Every archive is unpacked beside the live contents first, so a damaged
 * archive, a full disk or a stop costs nothing. Only then are the old contents
 * moved aside and the new ones moved in, which are renames on one filesystem
 * and run to the end once begun. Finding the old contents aside at the start
 * means an earlier restore was killed halfway, and the volume is not whole.
 *
 * A shell handles a signal only between commands or in `wait`, hence the tar in
 * the background. `find -exec … ;` reports no failures, hence the checks for
 * what is left. tar restores the numeric owners of the archive, not the helper
 * image's users of the same name.
 */
export const RESTORE_VOLUMES_SCRIPT = `
staged=${STAGED}
replaced=${REPLACED}
unchanged=${VOLUMES_UNCHANGED_EXIT_CODE}
unpacking=

copy_access() {
  chown "$(stat -c %u:%g "$1")" "$2" && chmod "$(stat -c %a "$1")" "$2"
}

prepare() (
  cd "/target/$1" && rm -rf "$staged" && mkdir "$staged" && copy_access . "$staged"
)

give_up() {
  trap "" HUP INT TERM
  if [ -n "$unpacking" ]; then
    kill "$unpacking" 2>/dev/null
    wait "$unpacking"
  fi
  for volume in /target/*; do rm -rf "$volume/$staged"; done
  exit "$unchanged"
}

exchange() (
  cd "/target/$1" && rm -rf "$replaced" && mkdir "$replaced" &&
    find . -mindepth 1 -maxdepth 1 ! -name "$staged" ! -name "$replaced" -exec mv {} "$replaced" ";" &&
    [ "$(ls -A | wc -l)" -eq 2 ] &&
    find "$staged" -mindepth 1 -maxdepth 1 -exec mv {} . ";" &&
    copy_access "$staged" . && rmdir "$staged" && rm -rf "$replaced"
)

echo ${VOLUME_RESTORE_STARTED}
trap give_up HUP INT TERM
for volume in /target/*; do
  [ ! -e "$volume/$replaced" ] || unchanged=1
done

index=0
for archive in "$@"; do
  index=$((index + 1))
  prepare "$index" || give_up
  tar --numeric-owner -xzf "/backup/$archive" -C "/target/$index/$staged" &
  unpacking=$!
  wait "$unpacking" || give_up
  unpacking=
done

trap "" HUP INT TERM
index=0
for archive in "$@"; do
  index=$((index + 1))
  exchange "$index" || exit 1
done
`;

/** Deletes what a restore that was killed had unpacked in the volumes under `/target`. */
const DISCARD_UNPACKED_SCRIPT = `for volume in /target/*; do rm -rf "$volume/${STAGED}"; done`;

/**
 * Writes the archive of the volume at `/source` to the standard output, without
 * what a restore that was killed had unpacked there. Such a restore can also
 * have left the volume half replaced, which is no state to keep a backup of.
 */
export const ARCHIVE_VOLUME_SCRIPT = `
if [ -e /source/${REPLACED} ]; then
  echo "an interrupted restore left it half replaced, run that restore again" >&2
  exit 1
fi
exec tar -czf - --exclude=./${STAGED} -C /source .
`;

/** A volume may hold neither its old contents nor the backup's. */
export class VolumesNotWholeError extends Error {}

/** Runs a script of the pinned helper on volumes, as root and without network. */
async function runVolumeHelper(
  volumeNames: readonly string[],
  helperImage: string,
  { script, args = [], mounts = [] }: { script: string; args?: string[]; mounts?: string[] },
) {
  // An image id or the launcher's own image: present, or refused before a volume is touched.
  await ensureHostImages([helperImage]);
  return execa(
    "docker",
    [
      "run",
      coreServices.NO_PULL_FLAG,
      "--rm",
      "--init",
      "--label",
      "openmapx.backup-restore=true",
      "--user",
      "0:0",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      ...volumeNames.flatMap((name, index) => ["-v", `${name}:/target/${index + 1}`]),
      ...mounts.flatMap((mount) => ["-v", mount]),
      helperImage,
      "-c",
      script,
      ...args,
    ],
    { ...cliProcessOptions(), reject: false },
  );
}

/**
 * Restores a service's volumes with the pinned archive helper, as root so it
 * can write every file back with its owner. It reads the archives through a
 * read-only bind of the backup directory. Throws `VolumesNotWholeError` unless
 * the volumes are known to be untouched.
 */
export async function restoreServiceVolumes(
  volumes: readonly BackupVolumeComponent[],
  backupDir: string,
  helperImage: string,
): Promise<void> {
  const volumeNames = volumes.map((volume) => volume.resolvedName);
  const result = await runVolumeHelper(volumeNames, helperImage, {
    script: RESTORE_VOLUMES_SCRIPT,
    args: ["restore-volumes", ...volumes.map((volume) => volume.file)],
    mounts: [`${backupDir}:/backup:ro`],
  });
  if (result.exitCode === 0) return;
  const names = volumeNames.join(", ");
  const detail = `(exit ${result.exitCode}): ${result.stderr ?? ""}`;
  // Docker answers alike for a helper it could not start and one it lost track of.
  if (!result.stdout?.includes(VOLUME_RESTORE_STARTED))
    throw new Error(`The helper to restore ${names} did not start, nothing was replaced ${detail}`);
  if (result.exitCode === VOLUMES_UNCHANGED_EXIT_CODE)
    throw new Error(`Unpacking the archives of ${names} failed, nothing was replaced ${detail}`);
  throw new VolumesNotWholeError(`Replacing the contents of ${names} failed ${detail}`);
}

/**
 * Frees the space of what a restore that was killed had unpacked in these
 * volumes. A restore deletes it too, but only once its own copy has room.
 */
export async function discardUnpackedArchives(
  volumes: readonly BackupVolumeComponent[],
  helperImage: string,
): Promise<void> {
  const listed = await execa("docker", ["volume", "ls", "--format", "{{.Name}}"], {
    ...cliProcessOptions(),
    reject: false,
  });
  // Mounting a volume that does not exist would create it.
  const existing = new Set(listed.stdout.split("\n"));
  const names = volumes.map((volume) => volume.resolvedName).filter((name) => existing.has(name));
  if (names.length === 0) return;
  await runVolumeHelper(names, helperImage, { script: DISCARD_UNPACKED_SCRIPT });
}

/** How much space the contents of a volume archive need. */
export async function unpackedArchiveBytes(file: string): Promise<number> {
  let bytes = 0;
  try {
    await pipeline(createReadStream(file), createGunzip(), async (contents) => {
      for await (const chunk of contents) bytes += (chunk as Buffer).length;
    });
  } catch (cause) {
    throw new Error("Backup archive cannot be read", { cause });
  }
  return bytes;
}
