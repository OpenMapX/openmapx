import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWrite } from "../../release-files";
import { type DatasetMetadata, datasetMetadataSchema } from "./contracts/datasets";

interface State {
  datasets: DatasetMetadata[];
}

type StateLoadStatus = "missing" | "ok" | "corrupt";

interface StateLoadDiagnostics {
  status: StateLoadStatus;
  error: string | null;
}

export class DatasetStateStore {
  readonly path: string;
  private state: State = { datasets: [] };
  private loadDiagnostics: StateLoadDiagnostics = { status: "missing", error: null };

  constructor(dataDir: string) {
    this.path = join(dataDir, ".data-manager-state.json");
    this.loadFromDisk();
  }

  reload(): { datasets: number } {
    this.loadFromDisk();
    return { datasets: this.state.datasets.length };
  }

  getLoadDiagnostics(): StateLoadDiagnostics {
    return { ...this.loadDiagnostics };
  }

  private loadFromDisk(): void {
    this.state = { datasets: [] };
    try {
      // Check and read through one descriptor so the file cannot change in between.
      let fd: number;
      try {
        fd = openSync(this.path, "r");
      } catch (err) {
        const dangling = lstatSync(this.path, { throwIfNoEntry: false }) !== undefined;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT" || dangling) throw err;
        this.loadDiagnostics = { status: "missing", error: null };
        return;
      }
      let text: string;
      try {
        if (!fstatSync(fd).isFile()) throw Error("Dataset inventory is not a regular file");
        text = readFileSync(fd, "utf-8");
      } finally {
        closeSync(fd);
      }
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || !("version" in parsed) || parsed.version !== 1) {
        throw new Error("Unsupported dataset inventory version");
      }
      if (!("datasets" in parsed) || !Array.isArray(parsed.datasets))
        throw new Error("state file must contain a datasets array");
      const datasets = parsed.datasets;
      for (const [index, dataset] of datasets.entries()) {
        if (!datasetMetadataSchema.safeParse(dataset).success) {
          throw new Error(`state file contains invalid dataset metadata at index ${index}`);
        }
      }
      this.state = { datasets: datasets as DatasetMetadata[] };
      this.loadDiagnostics = { status: "ok", error: null };
    } catch (err) {
      // Start empty on corrupt state, but retain a diagnostic so evidence
      // consumers can distinguish "no datasets have ever been downloaded"
      // from "the inventory could not be read".
      this.loadDiagnostics = {
        status: "corrupt",
        error: err instanceof Error ? err.message.slice(0, 500) : "invalid state file",
      };
    }
  }

  getAll(): DatasetMetadata[] {
    return [...this.state.datasets];
  }

  private current(): DatasetMetadata[] {
    this.loadFromDisk();
    if (this.loadDiagnostics.status === "corrupt")
      throw Error(`Corrupt dataset inventory: ${this.loadDiagnostics.error}`);
    return this.getAll();
  }

  upsert(d: DatasetMetadata): void {
    const datasets = this.current();
    const idx = datasets.findIndex((x) => x.type === d.type && x.id === d.id);
    if (idx >= 0) datasets[idx] = datasetMetadataSchema.parse(d);
    else datasets.push(datasetMetadataSchema.parse(d));
    this.persist(datasets);
  }

  replaceType(type: DatasetMetadata["type"], datasets: DatasetMetadata[]): void {
    this.persist([
      ...this.current().filter((dataset) => dataset.type !== type),
      ...datasetMetadataSchema.array().parse(datasets),
    ]);
  }

  remove(type: DatasetMetadata["type"], id: string): boolean {
    return this.removeWhere((d) => d.type === type && d.id === id) > 0;
  }

  removeWhere(matches: (dataset: DatasetMetadata) => boolean): number {
    const current = this.current();
    const kept = current.filter((entry) => !matches(entry));
    const removed = current.length - kept.length;
    if (removed) this.persist(kept);
    return removed;
  }

  private persist(datasets: DatasetMetadata[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    atomicWrite(this.path, JSON.stringify({ version: 1, datasets }), 0o600);
    this.state = { datasets };
    this.loadDiagnostics = { status: "ok", error: null };
  }
}
