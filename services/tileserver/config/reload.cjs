// TileServer GL pins a descriptor for each local PMTiles source. Ask its
// built-in reload handler to reopen sources after atomic replacement.
const { watchFile } = require("node:fs");
const { isMainThread } = require("node:worker_threads");
if (isMainThread && process.env.TILESERVER_BASEMAP?.trim().toLowerCase() === "openfreemap") {
  watchFile("/data/world/planet.pmtiles", { persistent: false, interval: 2000 }, (now, before) => {
    if (now.ino !== before.ino && process.listenerCount("SIGHUP"))
      process.kill(process.pid, "SIGHUP");
  });
}
