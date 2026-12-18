import type { ReleaseServiceFiles } from "./release-service-files";
import {
  type ActiveOverride,
  describeServiceOverrides,
  type ServiceOverrides,
} from "./service-overrides";

/**
 * One line of the service file report. `info` says how things are when
 * nothing needs doing (the overrides in use); `warn` asks the operator to
 * look at something.
 */
export interface ServiceFileReportLine {
  level: "info" | "warn";
  message: string;
}

const info = (message: string): ServiceFileReportLine => ({ level: "info", message });

export const SERVICE_FILES_BUILT_INTO_IMAGE =
  "Under OPENMAPX_RELEASE=local the CLI used the service files built into its image. To use newer files, rebuild the CLI image or render from the checkout.";

/**
 * What render and `check` say
 * about the service files: where they came from under
 * `OPENMAPX_RELEASE=local`, and the overrides in use, those whose release
 * file changed since and those ignored. Names only, never contents.
 */
export function describeServiceFiles(options: {
  release: ReleaseServiceFiles;
  overrides: ServiceOverrides;
  stale: readonly ActiveOverride[];
}): ServiceFileReportLine[] {
  return [
    ...(options.release.builtIntoImage ? [info(SERVICE_FILES_BUILT_INTO_IMAGE)] : []),
    ...describeServiceOverrides(options.overrides, options.stale),
  ];
}
