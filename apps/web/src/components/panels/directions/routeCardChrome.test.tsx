import { type ReactNode, useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Detent } from "@/components/panels/sheet/detents";
import { DetailChromeContext } from "@/components/panels/sheet/mobileSheetShared";
import { MobileSheetContext } from "@/components/panels/sheet/sheetState";
import { act, fireEvent, render, screen, within } from "@/test";
import { RouteCardActions } from "./routeCardChrome";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

type Report = (entry: Partial<IntersectionObserverEntry>) => void;
let reports: Report[] = [];

class ControlledIntersectionObserver {
  constructor(callback: IntersectionObserverCallback) {
    reports.push((entry) =>
      callback([entry as IntersectionObserverEntry], this as unknown as IntersectionObserver),
    );
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  reports = [];
  vi.stubGlobal("IntersectionObserver", ControlledIntersectionObserver);
});
afterEach(() => vi.unstubAllGlobals());

/** The sheet's docked footer slot, as MobileBottomSheet renders it. */
function Sheet({ detent, children }: { detent: Detent; children: ReactNode }) {
  const [footer, setFooter] = useState<ReactNode>(null);
  const chrome = useMemo(() => ({ setHeader: () => {}, setFooter }), []);
  return (
    <DetailChromeContext.Provider value={chrome}>
      <MobileSheetContext.Provider
        value={{ detent, isExpanded: detent === "full", inSheet: true, snapTo: () => {} }}
      >
        {children}
        <div data-testid="sheet-footer">{footer}</div>
      </MobileSheetContext.Provider>
    </DetailChromeContext.Provider>
  );
}

function renderInSheet(detent: Detent, onStart = vi.fn()) {
  render(
    <Sheet detent={detent}>
      <RouteCardActions onDetails={vi.fn()} onStart={onStart} />
    </Sheet>,
  );
  return { onStart, footer: () => screen.getByTestId("sheet-footer") };
}

const START = "navigation.start";

describe("RouteCardActions in a phone's sheet", () => {
  it("docks Start at the sheet's bottom edge while the row is below the fold", () => {
    const { onStart, footer } = renderInSheet("mid");
    act(() => reports.at(-1)?.({ isIntersecting: false, intersectionRatio: 0 }));
    fireEvent.click(within(footer()).getByRole("button", { name: START }));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("docks Start while the row is only partly on screen", () => {
    const { footer } = renderInSheet("mid");
    act(() => reports.at(-1)?.({ isIntersecting: true, intersectionRatio: 0.4 }));
    expect(within(footer()).getByRole("button", { name: START })).toBeTruthy();
  });

  it("leaves the footer empty once the whole row is on screen", () => {
    const { footer } = renderInSheet("mid");
    act(() => reports.at(-1)?.({ isIntersecting: false, intersectionRatio: 0 }));
    act(() => reports.at(-1)?.({ isIntersecting: true, intersectionRatio: 1 }));
    expect(footer().childElementCount).toBe(0);
  });

  it("keeps a lowered sheet's footer empty", () => {
    const { footer } = renderInSheet("peek");
    act(() => reports.at(-1)?.({ isIntersecting: false, intersectionRatio: 0 }));
    expect(footer().childElementCount).toBe(0);
  });

  it("docks nothing for a mode without guidance", () => {
    render(
      <Sheet detent="mid">
        <RouteCardActions onDetails={vi.fn()} />
      </Sheet>,
    );
    act(() => reports.at(-1)?.({ isIntersecting: false, intersectionRatio: 0 }));
    expect(screen.getByTestId("sheet-footer").childElementCount).toBe(0);
  });
});

it("observes nothing outside a sheet", () => {
  render(<RouteCardActions onDetails={vi.fn()} onStart={vi.fn()} />);
  expect(reports).toHaveLength(0);
  expect(screen.getAllByRole("button", { name: START })).toHaveLength(1);
});
