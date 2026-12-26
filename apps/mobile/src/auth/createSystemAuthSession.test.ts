import { AUTH_PURPOSES } from "@openmapx/core/navigation";
import { getRandomValues } from "expo-crypto";
import { openAuthSessionAsync } from "expo-web-browser";
import { createSystemAuthSession } from "./createSystemAuthSession";

jest.mock("../config/runtimeConfig", () => ({
  getRuntimeConfig: () => ({ webOrigin: "https://build.example" }),
}));
jest.mock("./verifiedCallbackSupport", () => ({ supportsVerifiedAuthCallback: () => true }));
jest.mock("expo-web-browser", () => ({
  openAuthSessionAsync: jest.fn(async () => ({ type: "cancel" })),
}));
jest.mock("expo-crypto", () => ({
  getRandomValues: jest.fn((bytes: Uint8Array) => bytes),
  CryptoDigestAlgorithm: { SHA256: "SHA256" },
  CryptoEncoding: { BASE64: "base64" },
  digestStringAsync: async () => "digest",
}));

it.each(AUTH_PURPOSES)(
  "rejects %s on an added server before creating any credentials",
  async (purpose) => {
    const auth = createSystemAuthSession({ webOrigin: "https://other.example" });
    expect(await auth.open(purpose)).toEqual({ status: "unsupported" });
    expect(getRandomValues).not.toHaveBeenCalled();
    expect(openAuthSessionAsync).not.toHaveBeenCalled();
  },
);

it("opens the verified browser flow for the exact build default", async () => {
  const auth = createSystemAuthSession({ webOrigin: "https://build.example" });
  expect(await auth.open("sign-in")).toEqual({ status: "cancelled" });
  expect(openAuthSessionAsync).toHaveBeenCalledWith(
    expect.stringMatching(/^https:\/\/build\.example\/mobile-auth\?/),
    "https://build.example/mobile-auth/callback",
    expect.anything(),
  );
});
