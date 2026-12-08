/**
 * Inspecting containers that were listed a moment before. Docker answers
 * `docker container inspect a b c` with exit status 1 when any of them no
 * longer exists, after printing the ones it found, so one container removed
 * between the listing and the inspect (a recreated service's old container,
 * a finished one-off) would fail the whole read.
 */

const NO_SUCH_CONTAINER = /\bNo such (?:container|object)\b/i;

/** Whether a failed Docker call reports a container (or `docker inspect` object) that does not exist. */
export function isNoSuchContainerError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { stderr, message } = error as { stderr?: unknown; message?: unknown };
  return [stderr, message].some((text) => typeof text === "string" && NO_SUCH_CONTAINER.test(text));
}

/**
 * Inspects `ids` with `inspect`, which runs one `docker container inspect`
 * for the ids it is given and returns its output. When that fails, each is
 * inspected alone, and one whose inspect fails is left out when it no longer
 * exists: Docker's error says so, or `exists` (for a runner whose errors do
 * not carry Docker's) finds no such container. Any other failure throws.
 * Returns the ids that were inspected, in the order given, and their output,
 * one inspect's output per line as Docker prints it.
 */
export async function inspectListedContainers(
  ids: readonly string[],
  inspect: (ids: readonly string[]) => Promise<string>,
  exists?: (id: string) => Promise<boolean>,
): Promise<{ ids: string[]; output: string }> {
  if (ids.length === 0) return { ids: [], output: "" };
  try {
    return { ids: [...ids], output: await inspect(ids) };
  } catch {
    // Which container failed, and why, is read from each one alone.
  }
  const present: string[] = [];
  const outputs: string[] = [];
  for (const id of ids) {
    let output: string;
    try {
      output = await inspect([id]);
    } catch (error) {
      if (await absent(id, error, exists)) continue;
      throw error;
    }
    present.push(id);
    outputs.push(output.replace(/\r?\n$/, ""));
  }
  return { ids: present, output: outputs.join("\n") };
}

async function absent(
  id: string,
  error: unknown,
  exists: ((id: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (isNoSuchContainerError(error)) return true;
  return exists ? !(await exists(id)) : false;
}
