// @vitest-environment jsdom

import { configureStorage, STORAGE_KEYS, type StorageAdapter } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readIntegrationStorageOwners,
  recordIntegrationStorageOwner,
} from "./integrationStorageOwners";
import { localStorageAdapter } from "./storage";

const KEY = STORAGE_KEYS.integrationStorageOwners.key;

beforeEach(() => {
  localStorage.clear();
  configureStorage(localStorageAdapter);
});

afterEach(() => {
  configureStorage(localStorageAdapter);
});

describe("integration storage owners", () => {
  it("records each integration once, in the order first seen", () => {
    recordIntegrationStorageOwner("acme");
    recordIntegrationStorageOwner("other");
    recordIntegrationStorageOwner("acme");
    expect(JSON.parse(localStorage.getItem(KEY) ?? "null")).toEqual(["acme", "other"]);
    expect(readIntegrationStorageOwners()).toEqual(["acme", "other"]);
  });

  it("reads nothing from an empty or unreadable index", () => {
    expect(readIntegrationStorageOwners()).toEqual([]);
    localStorage.setItem(KEY, "{not json");
    expect(readIntegrationStorageOwners()).toEqual([]);
    localStorage.setItem(KEY, JSON.stringify({ acme: true }));
    expect(readIntegrationStorageOwners()).toEqual([]);
    localStorage.setItem(KEY, JSON.stringify(["acme", 7, null, "other"]));
    expect(readIntegrationStorageOwners()).toEqual(["acme", "other"]);
  });

  it("starts a fresh index over an unreadable one", () => {
    localStorage.setItem(KEY, "{not json");
    recordIntegrationStorageOwner("acme");
    expect(readIntegrationStorageOwners()).toEqual(["acme"]);
  });

  it("never throws when the browser refuses storage", () => {
    const refusing: StorageAdapter = {
      getString: () => {
        throw new DOMException("denied", "SecurityError");
      },
      setString: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      remove: () => {
        throw new DOMException("denied", "SecurityError");
      },
    };
    configureStorage(refusing);
    expect(() => recordIntegrationStorageOwner("acme")).not.toThrow();
    expect(readIntegrationStorageOwners()).toEqual([]);
  });
});
