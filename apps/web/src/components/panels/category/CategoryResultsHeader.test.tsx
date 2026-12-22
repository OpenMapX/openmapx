// @vitest-environment jsdom

import type { Attribution } from "@openmapx/mobility-core/attribution";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CategoryResultsHeader } from "./CategoryResultsHeader";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const feeds: Attribution[] = ["alpha", "bravo", "charlie", "delta"].map((sourceId) => ({
  sourceId,
  name: sourceId,
  licensing: licensingFromDeclaration("CC0-1.0"),
}));

function renderHeader(isTransit: boolean) {
  return render(
    <CategoryResultsHeader
      count={4}
      isTransit={isTransit}
      sort="relevance"
      onSort={vi.fn()}
      distanceReference={null}
      showTravelTime={false}
      showMapUpdate={false}
      autoRefresh={false}
      onAutoRefresh={vi.fn()}
      attributions={feeds}
    />,
  );
}

describe("CategoryResultsHeader attribution visibility", () => {
  it.each([true, false])("keeps all eligible suppliers in one action (transit %s)", (isTransit) => {
    const view = renderHeader(isTransit);
    expect(view.container.querySelector("[data-source-id]")).toBeNull();
    expect(view.queryByRole("button", { name: "common.showMore" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "footer.attributions" }));
    for (const feed of feeds) expect(view.getByText(feed.name)).toBeVisible();
  });
});
