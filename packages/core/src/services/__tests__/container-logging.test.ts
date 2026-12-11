import { describe, expect, it } from "vitest";
import {
  CONTAINER_LOGGING_ENV,
  DEFAULT_CONTAINER_LOGGING,
  KNOWN_CONTAINER_LOGGING_VALUES,
  readContainerLoggingMode,
} from "../container-logging";

describe("readContainerLoggingMode", () => {
  it("reads the variable", () => {
    expect(readContainerLoggingMode({})).toBe("local");
    expect(readContainerLoggingMode({ OPENMAPX_CONTAINER_LOGGING: "daemon" })).toBe("daemon");
    expect(readContainerLoggingMode({ OPENMAPX_CONTAINER_LOGGING: "journald" })).toBe("daemon");
  });

  it("treats an empty or blank value as unset", () => {
    expect(readContainerLoggingMode({ [CONTAINER_LOGGING_ENV]: "" })).toBe("local");
    expect(readContainerLoggingMode({ [CONTAINER_LOGGING_ENV]: "  " })).toBe("local");
    expect(readContainerLoggingMode({ [CONTAINER_LOGGING_ENV]: " daemon " })).toBe("daemon");
  });

  it("keeps the values every release must read", () => {
    // Values only grow: a release that drops one renders differently from the
    // release that wrote the operator's .env.
    expect(KNOWN_CONTAINER_LOGGING_VALUES).toEqual(expect.arrayContaining(["", "daemon"]));
    expect(DEFAULT_CONTAINER_LOGGING).toEqual({
      driver: "local",
      options: { "max-size": "20m", "max-file": "5" },
    });
  });
});
