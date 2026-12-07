/** The release helper's entry: `node dist/release-helper.mjs`. */
import { runReleaseHelper } from "./run";

runReleaseHelper().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.stderr.write("release_helper_failed\n");
    process.exitCode = 1;
  },
);
