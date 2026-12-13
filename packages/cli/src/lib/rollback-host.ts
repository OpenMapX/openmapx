import { services } from "@openmapx/core/server";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";
import { generationImages } from "../release-helper/revert";
import { imagePresent, pullGenerationImage } from "./host-release-attempt";

/**
 * Makes every image the generation `revisionId` enables present on the host,
 * pulling the ones it lacks, before a rollback changes anything. Throws,
 * naming the image, when one cannot be pulled or is still absent afterwards.
 */
export async function pullRollbackImages(
  infraDir: string,
  revisionId: string,
  print: (line: string) => void,
): Promise<void> {
  const images = await generationImages(infraDir, revisionId);
  for (const reference of images) {
    if (await imagePresent(reference)) continue;
    print(`Pulling ${reference}`);
    try {
      await pullGenerationImage(reference, new AbortController().signal, infraDir);
    } catch (error) {
      throw new Error(
        `The image ${reference} could not be pulled, so nothing was rolled back: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!(await imagePresent(reference)))
      throw new Error(
        `The image ${reference} is still not on this host after its pull, so nothing was rolled back.`,
      );
  }
}

/**
 * The stack's service containers, read before a rollback changes anything.
 * Throws when they cannot be listed, or, naming it, when Compose would
 * replace a container this installation did not create: recreating every
 * service could settle neither.
 */
export function readRollbackContainers(infraDir: string): Promise<services.DriftContainer[]> {
  return stackContainers(infraDir);
}

/**
 * The drift of each of `containers`, as `readRollbackContainers` read them,
 * against the generation `revisionId`, every container hashed with the base
 * of the generation that created it. A service whose drift cannot be read
 * has no entry.
 */
export async function readRollbackDrift(
  infraDir: string,
  revisionId: string,
  containers: readonly services.DriftContainer[],
): Promise<Readonly<Record<string, services.ServiceDrift>>> {
  return services.serviceDrift(infraDir, containers, {
    revisionId,
    readHashes: services.composeConfigHashReader(helperDocker),
  });
}
