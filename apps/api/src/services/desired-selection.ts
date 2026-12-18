import { join } from "node:path";
import { findRepoRoot, services } from "@openmapx/core/server";

/** The desired roots may differ from the last successful render. */
export async function readDesiredSelection(): Promise<services.DesiredSelection> {
  const infraDir = join(findRepoRoot(), "infra", "docker");
  return process.env.NODE_ENV === "production" ||
    process.env.OPENMAPX_APPLIED_SERVICES !== undefined
    ? services.readServiceSelectionView(infraDir).desired
    : services.readDesiredSelection(infraDir);
}
