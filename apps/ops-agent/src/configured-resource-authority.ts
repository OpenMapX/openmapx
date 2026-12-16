import { loadConfiguredResourceAuthority } from "@openmapx/core/build-artifacts";

export function configurationPolicyRevision(
  configurationAuthorityRevision: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${configurationAuthorityRevision.slice(0, 48)}-${loadConfiguredResourceAuthority(env).revisionId}`;
}
