import { ApiClientError } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { extensionRefusal, lifecycleRefusal } from "./extensionRefusal";

describe("extension refusals", () => {
  it.each([
    [409, "EXTENSION_JOB_ACTIVE", "refusalJobActive", "refusalJobActive"],
    [404, "EXTENSION_NOT_RETAINED", "refusalNotRetained", "refusalNotRetained"],
    [
      400,
      "EXTENSION_REVOCATION_UNVERIFIED",
      "refusalRevocationUnverified",
      "refusalEnableRevocationUnverified",
    ],
  ])("localises %s %s wherever a refusal is shown", (status, code, message, lifecycleMessage) => {
    const error = new ApiClientError(status as number, { code, error: "detail" }, null);
    expect(extensionRefusal(error)).toEqual({ message, detail: ["detail"] });
    expect(lifecycleRefusal(error)).toEqual({ kind: "known", message: lifecycleMessage });
  });

  it.each([401, 403, 429, 500])("leaves HTTP %s to the page's error wording", (status) => {
    const error = new ApiClientError(status, { error: "server text" }, null);
    expect(lifecycleRefusal(error)).toBeNull();
  });
});
