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

/**
 * Replaces the contents of the volumes at `/target/1`, `/target/2`, … by the
 * archives of `/backup` named as arguments, in that order.
 *
 * Every archive is unpacked beside the live contents first, so a damaged
 * archive or a full disk costs nothing. Only then are the old contents moved
 * aside and the new ones moved in, which are renames on one filesystem.
 * `.openmapx-replaced` exists only during that exchange: finding it at the start
 * means an earlier restore stopped halfway, and the volume is not whole.
 *
 * `find -exec … ;` reports no failures, hence the checks for what is left.
 * tar restores the numeric owners of the archive, not the helper image's users
 * of the same name.
 */
export const RESTORE_VOLUMES_SCRIPT = `
staged=.openmapx-restore
replaced=.openmapx-replaced
unchanged=${VOLUMES_UNCHANGED_EXIT_CODE}

copy_access() {
  chown "$(stat -c %u:%g "$1")" "$2" && chmod "$(stat -c %a "$1")" "$2"
}

unpack() (
  cd "/target/$1" && rm -rf "$staged" && mkdir "$staged" && copy_access . "$staged" &&
    tar --numeric-owner -xzf "/backup/$2" -C "$staged"
)

exchange() (
  cd "/target/$1" && rm -rf "$replaced" && mkdir "$replaced" &&
    find . -mindepth 1 -maxdepth 1 ! -name "$staged" ! -name "$replaced" -exec mv {} "$replaced" ";" &&
    [ "$(ls -A | wc -l)" -eq 2 ] &&
    find "$staged" -mindepth 1 -maxdepth 1 -exec mv {} . ";" &&
    copy_access "$staged" . && rmdir "$staged" && rm -rf "$replaced"
)

for volume in /target/*; do
  [ ! -e "$volume/$replaced" ] || unchanged=1
done

index=0
for archive in "$@"; do
  index=$((index + 1))
  if ! unpack "$index" "$archive"; then
    for volume in /target/*; do rm -rf "$volume/$staged"; done
    exit "$unchanged"
  fi
done

index=0
for archive in "$@"; do
  index=$((index + 1))
  exchange "$index" || exit 1
done
`;

/** A volume may hold neither its old contents nor the backup's. */
export class VolumesNotWholeError extends Error {}

/**
 * Restores a service's volumes with the pinned archive helper, as root so it
 * can write every file back with its owner, without network. It reads the
 * archives through a read-only bind of the backup directory. Throws
 * `VolumesNotWholeError` unless the volumes are known to be untouched.
 */
export async function restoreServiceVolumes(
  volumes: readonly BackupVolumeComponent[],
  backupDir: string,
  helperImage: string,
): Promise<void> {
  // An image id or the launcher's own image: present, or refused before a volume is touched.
  await ensureHostImages([helperImage]);
  const result = await execa(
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
      ...volumes.flatMap((volume, index) => ["-v", `${volume.resolvedName}:/target/${index + 1}`]),
      "-v",
      `${backupDir}:/backup:ro`,
      helperImage,
      "-c",
      RESTORE_VOLUMES_SCRIPT,
      "restore-volumes",
      ...volumes.map((volume) => volume.file),
    ],
    { ...cliProcessOptions(), reject: false },
  );
  if (result.exitCode === 0) return;
  const names = volumes.map((volume) => volume.resolvedName).join(", ");
  const detail = `(exit ${result.exitCode}): ${result.stderr ?? ""}`;
  if (result.exitCode === VOLUMES_UNCHANGED_EXIT_CODE)
    throw new Error(`Unpacking the archives of ${names} failed, nothing was replaced ${detail}`);
  throw new VolumesNotWholeError(`Replacing the contents of ${names} failed ${detail}`);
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
