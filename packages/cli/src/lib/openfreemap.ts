import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  downloadPlanet,
  type PlanetRelease,
  planetRelease,
  resolvePlanetRelease,
  verifyPlanet,
} from "./openfreemap-download";
import { sha256File } from "./sha256-file";

const receipt = z.object({
  active: planetRelease.optional(),
  other: z
    .object({
      kind: z.enum(["partial", "staged", "previous", "held"]),
      release: planetRelease,
      automatic: z.boolean().optional(),
    })
    .optional(),
  switching: z.boolean().optional(),
});
type Receipt = z.infer<typeof receipt>;
export type WorldAction =
  | "download"
  | "refresh"
  | "activate"
  | "rollback"
  | "recover"
  | "previous"
  | "staged";
type Options = {
  signal?: AbortSignal;
  guard?: () => void;
  health?: (release: PlanetRelease) => Promise<boolean>;
};
function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error(`Expected a regular file: ${path}`);
  return stat;
}
function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function worldState(dataDir: string): Receipt {
  const path = join(dataDir, "openfreemap/state.json");
  const stat = regular(path);
  if (!stat) return {};
  if (stat.size > 16384) throw Error("Invalid OpenFreeMap receipt");
  return receipt.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function worldFile(dataDir: string, release: PlanetRelease) {
  return join(dataDir, "openfreemap", `${release.sha256}.pmtiles`);
}
export function activeWorld(dataDir: string) {
  const { active, switching } = worldState(dataDir);
  if (!active || switching) throw Error("OpenFreeMap world unavailable or switching");
  const path = join(dataDir, "openfreemap/live/planet.pmtiles");
  const stat = regular(path);
  const object = regular(worldFile(dataDir, active));
  if (!stat || stat.size !== active.bytes || stat.ino !== object?.ino || stat.dev !== object.dev)
    throw Error("OpenFreeMap live archive differs from receipt");
  return { path, active, stat };
}

// A SQLite writer lock is shared by the host CLI and Data Manager. Unlike a
// lock directory it is released by the OS even when the process is killed.
export async function manageWorld(dataDir: string, action: WorldAction, opts: Options = {}) {
  const root = join(dataDir, "openfreemap");
  const live = join(root, "live");
  const current = join(live, "planet.pmtiles");
  const automatic = action === "refresh";
  for (const path of [dataDir, root, live]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (automatic) return "No managed world map";
      mkdirSync(path, { mode: 0o755 });
      chmodSync(path, 0o755);
    } else if (!stat.isDirectory()) throw Error(`Expected a directory: ${path}`);
  }
  const lock = join(root, "writer.sqlite");
  regular(lock);
  const db = new DatabaseSync(lock);
  try {
    db.exec("BEGIN IMMEDIATE");
    const state = worldState(dataDir);
    const file = (release: PlanetRelease) => worldFile(dataDir, release);
    const guard = () => {
      opts.signal?.throwIfAborted();
      opts.guard?.();
    };
    function save(next: Receipt) {
      const tmp = join(root, "state.tmp");
      regular(tmp);
      rmSync(tmp, { force: true });
      writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      sync(tmp);
      renameSync(tmp, join(root, "state.json"));
      sync(root);
    }
    function publish(pin: PlanetRelease) {
      // Only the live link changes. Both generations stay addressable through
      // their hashes until the transaction has committed or been recovered.
      const temp = join(root, "publish.tmp");
      regular(temp);
      rmSync(temp, { force: true });
      linkSync(file(pin), temp);
      renameSync(temp, current);
      sync(live);
      sync(root);
    }
    async function verify(pin: PlanetRelease) {
      const path = file(pin);
      if (regular(path)?.size !== pin.bytes || (await sha256File(path)) !== pin.sha256)
        throw Error("OpenFreeMap archive failed verification");
      verifyPlanet(path, pin);
    }
    const { active, other } = state;
    guard();
    if (state.switching || action === "recover") {
      if (action !== "recover")
        throw Error("Interrupted activation. Run openmapx data openfreemap recover");
      const restore = active ?? (state.switching ? other?.release : undefined);
      if (!restore) throw Error("No archive to recover");
      await verify(restore);
      guard();
      publish(restore);
      save({
        active: restore,
        other:
          active && other ? { ...other, kind: state.switching ? "held" : other.kind } : undefined,
      });
      return "Verified and restored local archive";
    }
    if (active) activeWorld(dataDir);
    else if (regular(current)) throw Error("Unmanaged live archive");
    if (action === "previous" || action === "staged") {
      if (!other || (action === "previous") !== (other.kind === "previous"))
        throw Error("No matching archive to prune");
      if (active) await verify(active);
      guard();
      regular(file(other.release));
      rmSync(file(other.release), { force: true });
      save({ active });
      return "Pruned " + action;
    }
    let candidate = other?.release;
    if (action === "download" || automatic) {
      if (
        automatic &&
        (!active ||
          other?.kind === "held" ||
          other?.kind === "staged" ||
          (other?.kind === "partial" && !other.automatic))
      )
        return "No eligible managed map";
      if (other && other.kind !== "previous" && other.kind !== "partial")
        throw Error("Activate or prune the staged version first");
      const resume = other?.kind === "partial";
      candidate = resume ? other.release : await resolvePlanetRelease(opts.signal);
      if (active) {
        if (active.sha256 === candidate.sha256) return "Already current";
        if (candidate.run <= active.run || candidate.osmDate <= active.osmDate)
          throw Error("OpenFreeMap date did not advance");
        if (automatic && (!opts.health || !(await opts.health(active))))
          throw Error("Current world tiles are not healthy");
      }
      if (!resume) {
        if (regular(file(candidate))) throw Error("Refusing to overwrite an unmanaged file");
        if (other) {
          if (!automatic || !active)
            throw Error("Prune the previous archive before staging another");
          await verify(active);
          guard();
          regular(file(other.release));
          rmSync(file(other.release), { force: true });
        }
        state.other = { release: candidate, kind: "partial", automatic };
        save(state);
      }
      await downloadPlanet(candidate, file(candidate), opts.signal);
      verifyPlanet(file(candidate), candidate);
      chmodSync(file(candidate), 0o644);
      state.other = { release: candidate, kind: "staged", automatic };
      save(state);
      if (!automatic) return "Verified and staged " + candidate.run;
    } else {
      if (!candidate || other?.kind !== (action === "activate" ? "staged" : "previous"))
        throw Error("No suitable archive for " + action);
      await verify(candidate);
    }
    guard();
    save({ ...state, switching: true });
    publish(candidate);
    if (automatic && active && !(await opts.health?.(candidate).catch(() => false))) {
      publish(active);
      save({ active, other: { kind: "held", release: candidate } });
      if (!(await opts.health?.(active)))
        throw Error("Restored file but TileServer health is unknown");
      throw Error("New map failed health checks. Previous map restored");
    }
    save({
      active: candidate,
      other: active
        ? { release: active, kind: action === "rollback" ? "held" : "previous" }
        : undefined,
    });
    return "Installed " + candidate.run;
  } finally {
    db.close();
  }
}

// TileServer GL retains the old fd until SIGHUP. Check the release date and
// a tile rather than treating an HTTP listener as proof of activation.
export function worldHealth(host: "container" | number) {
  const origin =
    host === "container" ? "http://openmapx-tileserver:8080" : `http://127.0.0.1:${host}`;
  return async (pin: PlanetRelease) => {
    for (let i = 0; i < 15; i++) {
      try {
        const get = (path: string) =>
          fetch(origin + path, { signal: AbortSignal.timeout(2000), redirect: "error" });
        const json = await get("/data/world.json");
        if (json.ok && ((await json.json()) as { osm_date?: string }).osm_date === pin.osmDate) {
          const tile = await get("/data/world/0/0/0.pbf");
          if (tile.ok && (await tile.arrayBuffer()).byteLength) return true;
        }
      } catch {
        /* Brief connection refusal during reload. */
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  };
}
