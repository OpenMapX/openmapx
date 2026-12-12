import "@openmapx/core/undici-fetch";
import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";

// OAuth discovery can run during module initialization, before the registry
// reads the operator's saved permission. Keep the local engine seed available.
setOsmQueryEngineState({ ...getOsmQueryEngineState(), allowPublicOverpass: false });
