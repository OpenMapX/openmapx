import type { SearchIntent } from "@openmapx/integration-framework";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NlpSearchCard } from "./NlpSearchCard";

vi.mock("next-intl", () => ({ useTranslations: (ns: string) => (key: string) => `${ns}.${key}` }));

const intent: SearchIntent = {
  filter: { selectors: [{ tags: [{ key: "amenity", op: "=", value: "cafe" }] }] },
  spatial_constraint: { type: "current_view" },
  time_constraint: null,
  sort_by: "relevance",
  unmapped_attributes: [],
  confidence: 0.6,
  explanation: "cafés with wifi",
};

describe("NlpSearchCard", () => {
  it("names the language model that read the search", () => {
    render(<NlpSearchCard intent={intent} aiLabel="Gemini" onActivate={() => {}} />);
    expect(screen.getByRole("button")).toHaveTextContent(
      "AIcafés with wifisearch.aiPoweredSearch · Gemini",
    );
  });

  it("claims no AI when none was involved, and says where it searches", () => {
    const { rerender } = render(
      <NlpSearchCard intent={intent} aiLabel={undefined} onActivate={() => {}} />,
    );
    expect(screen.getByRole("button")).toHaveTextContent(/^cafés with wifisearch\.searchInArea$/);

    const near: SearchIntent = {
      ...intent,
      spatial_constraint: { type: "near_place", place_name: "Köln" },
      explanation: "Cafés in Köln",
    };
    rerender(<NlpSearchCard intent={near} aiLabel={undefined} onActivate={() => {}} />);
    expect(screen.getByRole("button")).toHaveTextContent(/^Cafés in Köln$/);
  });
});
