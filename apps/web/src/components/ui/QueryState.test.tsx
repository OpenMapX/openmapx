// @vitest-environment jsdom

import en from "@openmapx/i18n/locales/en.json";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithIntl } from "@/test/intl";
import { QueryState } from "./QueryState";

type Query = Parameters<typeof QueryState<string[]>>[0]["query"];

function query(state: Partial<Query>): Query {
  return {
    data: undefined,
    isError: false,
    isPending: false,
    isFetching: false,
    fetchStatus: "idle",
    refetch: vi.fn(),
    ...state,
  };
}

function show(state: Query) {
  return renderWithIntl(
    <QueryState query={state} isEmpty={(links) => links.length === 0} empty={<p>No links yet</p>}>
      {(links) => <p>{links.join(", ")}</p>}
    </QueryState>,
    { messages: { common: en.common } },
  );
}

describe("QueryState", () => {
  it("does not say that there is nothing while it waits", async () => {
    await show(query({ isPending: true, isFetching: true, fetchStatus: "fetching" }));
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByText("No links yet")).toBeNull();
  });

  it("offers another try when the first request fails, not an empty state", async () => {
    const failed = query({ isError: true });
    await show(failed);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load this");
    expect(screen.queryByText("No links yet")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(failed.refetch).toHaveBeenCalledOnce();
  });

  it("says that there is nothing after a successful empty answer", async () => {
    await show(query({ data: [] }));
    expect(screen.getByText("No links yet")).toBeInTheDocument();
  });

  it("keeps known data when a refresh fails and says that it may be old", async () => {
    await show(query({ data: ["Summer trip"], isError: true }));
    expect(screen.getByText("Summer trip")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("may be out of date");
  });

  it("shows nothing for a query that is switched off", async () => {
    const { container } = await show(query({ isPending: true }));
    expect(container).toHaveTextContent("");
  });
});
