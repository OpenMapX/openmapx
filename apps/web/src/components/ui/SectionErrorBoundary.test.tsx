import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

import { SectionErrorBoundary } from "./SectionErrorBoundary";

let shouldThrow = true;
function Flaky() {
  if (shouldThrow) throw new RangeError("Invalid time zone specified: Mars/Olympus_Mons");
  return <p>section body</p>;
}

describe("SectionErrorBoundary", () => {
  beforeEach(() => {
    shouldThrow = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps a failing section to itself and lets it render again", () => {
    render(
      <div>
        <p>sibling</p>
        <SectionErrorBoundary>
          <Flaky />
        </SectionErrorBoundary>
      </div>,
    );

    expect(screen.getByText("sibling")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("sectionFailed");

    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    expect(screen.getByText("section body")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
