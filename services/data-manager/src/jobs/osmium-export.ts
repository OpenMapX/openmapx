import { createInterface } from "node:readline";
import { execa } from "execa";
import { dataWorkerSignal } from "./execution/worker-scope.js";

/**
 * Runs `osmium export` and yields one GeoJSON feature per line. The output is
 * streamed: a country-sized export is gigabytes and fits neither in one string
 * nor in execa's buffer. A failed export rejects after its last complete line,
 * and a consumer that stops early ends the process.
 */
export async function* osmiumFeatureLines(
  pbfPath: string,
  indexArgs: readonly string[],
): AsyncGenerator<string> {
  const osmium = execa(
    "osmium",
    [
      "export",
      ...indexArgs,
      "-f",
      "geojsonseq",
      "--add-unique-id=type_id",
      "--attributes=type,id",
      pbfPath,
    ],
    { cancelSignal: dataWorkerSignal(), stdout: "pipe", stderr: "inherit", buffer: false },
  );
  // The export can fail while the consumer is writing a batch and nobody awaits
  // it yet, and an unobserved rejection ends this service. The `await` below
  // still reports the failure.
  osmium.catch(() => undefined);
  const lines = createInterface({ input: osmium.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  let exited = false;
  try {
    for await (const raw of lines) {
      // geojsonseq may prefix each record with the RS (0x1e) control character.
      const line = (raw.charCodeAt(0) === 0x1e ? raw.slice(1) : raw).trim();
      if (line) yield line;
    }
    await osmium;
    exited = true;
  } finally {
    lines.close();
    if (!exited) {
      osmium.kill("SIGTERM");
      await osmium.catch(() => undefined);
    }
  }
}
