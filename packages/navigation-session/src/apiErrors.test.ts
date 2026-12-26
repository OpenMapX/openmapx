import { ApiClientError, ApiRequestAbortedError } from "@openmapx/core/navigation/api";
import { describe, expect, it } from "vitest";
import { isUpdateRequired } from "./apiErrors";

describe("isUpdateRequired", () => {
  it("recognises the API's refusal of an unsupported protocol", () => {
    expect(
      isUpdateRequired(new ApiClientError(426, { code: "MOBILE_PROTOCOL_UNSUPPORTED" }, null)),
    ).toBe(true);
  });

  it.each([
    new ApiClientError(400, null, null),
    new ApiClientError(503, null, 30),
    new ApiRequestAbortedError("timeout"),
    new TypeError("Network request failed"),
    null,
  ])("leaves other failures to their own handling (%p)", (error) => {
    expect(isUpdateRequired(error)).toBe(false);
  });
});
