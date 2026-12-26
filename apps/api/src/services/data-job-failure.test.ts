import { describe, expect, it } from "vitest";
import { dataJobMessage } from "./data-job-failure";

describe("dataJobMessage", () => {
  it.each([
    "fetch exited 1: X-Api-Key: synthetic-key",
    "fetch exited 1: X-Api-Key:\n  synthetic-key",
    'fetch exited 1: {"api_key":\n "synthetic-key"}',
    'fetch exited 1: {"api_key": "synthetic-key"}\nsecond line',
    "fetch exited 1: Authorization:\r\n\tBearer synthetic-key\nsecond line",
  ])("hides a credential in %j", (message) => {
    const shown = dataJobMessage(message);
    expect(shown).toMatch(/^fetch exited 1: /);
    expect(shown).toContain("[redacted]");
    expect(shown).not.toContain("synthetic-key");
  });

  it("shows several lines as one", () => {
    expect(dataJobMessage("curl: (28) Connection timed out\n\n  after 30 s\n")).toBe(
      "curl: (28) Connection timed out after 30 s",
    );
  });
});
