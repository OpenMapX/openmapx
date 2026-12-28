import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const { getPrivacyDataRequests, session, translate } = vi.hoisted(() => ({
  getPrivacyDataRequests: vi.fn(),
  session: { current: null as unknown },
  translate: (key: string) => key,
}));
vi.mock("next-intl", async () => ({
  ...(await import("@/test/intl")).mockNextIntl(),
  useTranslations: () => translate,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  getPrivacyDataRequests,
  useSession: () => session.current,
}));

import { SessionAuthorityBoundary } from "@/providers/SessionAuthorityBoundary";
import { PrivacySettingsClient } from "./PrivacySettingsClient";

const page = () => (
  <SessionAuthorityBoundary>
    <PrivacySettingsClient />
  </SessionAuthorityBoundary>
);

it("reads the requests again once it is known who is signed in", async () => {
  session.current = { data: null, isPending: true, error: null };
  const request = { id: "a", kind: "portability", status: "in_progress", version: 1 };
  getPrivacyDataRequests.mockResolvedValueOnce({ requests: [request] });
  const { rerender } = render(page());
  expect(await screen.findByText("privacyData.portability")).toBeVisible();

  const data = { user: { id: "ada" }, session: { id: "session-ada" } };
  session.current = { data, isPending: false, error: null };
  getPrivacyDataRequests.mockResolvedValueOnce({ requests: [] });
  rerender(page());
  expect(screen.queryByText("privacyData.portability")).not.toBeInTheDocument();
  expect(await screen.findByText("privacyData.noRequests")).toBeVisible();
});
