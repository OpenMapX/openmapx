// TileServer GL pins a descriptor for each local PMTiles source. Ask its
// built-in reload handler to reopen sources after atomic replacement.
const { watchFile } = require("node:fs");
const { isMainThread } = require("node:worker_threads");
const basemap = process.env.TILESERVER_BASEMAP?.trim().toLowerCase();
if (isMainThread && basemap === "openfreemap") {
  watchFile("/data/world/planet.pmtiles", { persistent: false, interval: 2000 }, (now, before) => {
    if (now.ino !== before.ino && process.listenerCount("SIGHUP"))
      process.kill(process.pid, "SIGHUP");
  });
}

// Both dataset names refer to the same immutable hardlink in the managed,
// read-only mount. A replacement can retire this name but cannot repoint it.
// TileServer only advertises data it opened. A stale process keeps its old ID.
function regionalConfig(directory, config) {
  const fs = require("node:fs");
  const { createHash, randomUUID } = require("node:crypto");
  const { join } = require("node:path");
  const alias = fs.lstatSync(join(directory, "tiles.mbtiles"), { bigint: true });
  if (!alias.isFile() || !alias.size) return;
  const names = fs.readdirSync(directory).filter((name) => {
    if (!/^\.openmapx-regional-[a-f0-9-]{36}\.mbtiles$/.test(name)) return false;
    const link = fs.lstatSync(join(directory, name), { bigint: true });
    return link.isFile() && link.dev === alias.dev && link.ino === alias.ino;
  });
  if (names.length !== 1) return;
  const name = names[0];
  const fd = fs.openSync(join(directory, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const hash = createHash("sha256");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const count = fs.readSync(fd, buffer);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.dev !== alias.dev || after.ino !== alias.ino || after.ctimeNs !== alias.ctimeNs)
      return;
  } finally {
    fs.closeSync(fd);
  }
  const id = `omx_${hash.digest("hex")}_${randomUUID()}`;
  config.data.openmapx = { mbtiles: name };
  config.data[id] = { mbtiles: name };
  return config;
}
module.exports = { regionalConfig };
if (isMainThread && basemap === "build" && process.argv.includes("--public_url")) {
  const fs = require("node:fs");
  try {
    const config = regionalConfig(
      "/data/mbtiles",
      JSON.parse(fs.readFileSync("/data/config.json", "utf8")),
    );
    if (config) {
      const path = `${fs.mkdtempSync("/tmp/openmapx-tiles-")}/config.json`;
      fs.writeFileSync(path, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      process.argv.push("--config", path);
    }
  } catch {
    // A hosted-only or pre-upgrade mount has no verified regional dataset.
    // Keep serving its original config without geographic fallback.
  }
}
