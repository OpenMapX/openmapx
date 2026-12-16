import { join } from "node:path";
import { findRepoRoot, services } from "@openmapx/core/server";

/** The desired roots may differ from the last successful render. */
export async function readDesiredSelection(): Promise<services.DesiredSelection> {
  const infraDir = join(findRepoRoot(), "infra", "docker");
  return process.env.NODE_ENV === "production" || process.env.OPS_AGENT_URL?.trim()
    ? services.readServiceSelectionView(infraDir).desired
    : services.readDesiredSelection(infraDir);
}
