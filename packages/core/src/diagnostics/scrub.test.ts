import { describe, expect, it } from "vitest";
import { dataJobMessage } from "./scrub";

describe("dataJobMessage", () => {
  it.each([
    "fetch exited 1: X-Api-Key: synthetic-key",
    "fetch exited 1: X-Api-Key:\n  synthetic-key",
    'fetch exited 1: {"api_key":\n "synthetic-key"}',
    'fetch exited 1: {"api_key": "synthetic-key"}\nsecond line',
    "fetch exited 1: Authorization:\r\n\tBearer synthetic-key\nsecond line",
    "fetch exited 1: X-Api-K\ney: synthetic-key",
    "fetch exited 1: pass\r\nword=\nsynthetic-key",
    "fetch exited 1: process failed\npass\nword=synthetic-key",
    "fetch exited 1: script pass\n  word=synthetic-key",
    "fetch exited 1: \u001b[31mto\u001b[0mken: synthetic-key",
    "fetch exited 1: Headers:\n  X-Api-Key: synthetic-key-1\n  X-Auth-Token: synthetic-key-2",
    "fetch exited 1: X-Api-Key: synthetic-key-1\nX-Api-K\ney: synthetic-key-2",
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
    // Marks that reorder text would change what a terminal shows.
    expect(dataJobMessage("answered 500: \u202e002\u202c\u2066\u061cok\u2069")).toBe(
      "answered 500: 002 ok",
    );
  });
});
