import { expect, it } from "vitest";

// Passes only while ./setup.ts waits for imports a test leaves behind. Without
// that, this file reports "Vite module runner has been closed" after its test.
it("may end while a lazily loaded component is still on its way", () => {
  void import("@/components/auth/AccountSettingsDialog");
  expect(document.body).toBeInTheDocument();
});
