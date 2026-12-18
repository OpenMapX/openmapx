/** A rendered deployment declares its applied services even when the host snapshot is stale. */
export function isSelfHostedDeployment(): boolean {
  return process.env.OPENMAPX_APPLIED_SERVICES !== undefined;
}
