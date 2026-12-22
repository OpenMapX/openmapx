import { STORAGE_KEYS } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getNlpConsent, setNlpConsent } from "../nlpConsent";

const key = STORAGE_KEYS.nlpCloudConsent.key;

describe("NLP cloud consent", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it.each(["true", "false", "invalid", "{}", '{"scope":"alice","allowed":"true"}'])(
    "does not reuse a legacy or invalid choice (%s)",
    (stored) => {
      localStorage.setItem(key, stored);
      expect(getNlpConsent("alice")).toBeNull();
    },
  );

  it("scopes acceptance and withdrawal to the disclosed processors and account", () => {
    expect(getNlpConsent("alice")).toBeNull();
    setNlpConsent(true, "alice");
    expect(getNlpConsent("alice")).toBe(true);
    expect(getNlpConsent("bob")).toBeNull();
    setNlpConsent(false, "alice");
    expect(getNlpConsent("alice")).toBe(false);
    expect(getNlpConsent("bob")).toBeNull();
  });

  it("removes a previous grant even when saving a refusal fails", () => {
    setNlpConsent(true, "storage-full");
    const writes = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Quota exceeded");
    });
    try {
      setNlpConsent(false, "storage-full");
      expect(getNlpConsent("storage-full")).toBe(false);
      expect(localStorage.getItem(key)).toBeNull();
    } finally {
      writes.mockRestore();
    }
  });
});
