import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { LegalTabBar } from "./LegalTabBar";

const path = vi.hoisted(() => ({ current: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => path.current }));

const pages = [
  { label: "Imprint", href: "/imprint" },
  { label: "Privacy", href: "/privacy" },
];

it.each([
  ["/privacy", ["Privacy"]],
  ["/support", []],
])("marks the tab of %s", (pathname, selected) => {
  path.current = pathname;
  render(<LegalTabBar pages={pages} />);

  expect(screen.queryAllByRole("tab", { selected: true }).map((tab) => tab.textContent)).toEqual(
    selected,
  );
});
