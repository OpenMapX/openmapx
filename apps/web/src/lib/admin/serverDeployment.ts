import { getAdminDeployment, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { createApiClient, serverApiUrl, TWO_FACTOR_REQUIRED } from "@openmapx/core/server-api";

const DEPLOYMENT_READ_TIMEOUT_MS = 30_000;

export interface AdminDeploymentRead {
  /** Null while the API could not say. */
  selfHosted: boolean | null;
  /** The API refuses administration until the account signs in with its second factor. */
  secondFactorRequired: boolean;
}

/** Request cookies belong only to this request's client, never the browser singleton. */
export async function readAdminDeployment(cookieHeader: string): Promise<AdminDeploymentRead> {
  const client = createApiClient({ baseUrl: serverApiUrl(), credentials: "omit" });
  try {
    const response = await getAdminDeployment({
      client,
      headers: { cookie: cookieHeader },
      cache: "no-store",
      timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS,
    });
    if (
      response.status === 403 &&
      "code" in response.data &&
      response.data.code === TWO_FACTOR_REQUIRED
    )
      return { selfHosted: null, secondFactorRequired: true };
    return { selfHosted: unwrapAdminResponse(response).selfHosted, secondFactorRequired: false };
  } catch {
    return { selfHosted: null, secondFactorRequired: false };
  }
}

export async function getSelfHosted(cookieHeader: string): Promise<boolean | null> {
  return (await readAdminDeployment(cookieHeader)).selfHosted;
}
