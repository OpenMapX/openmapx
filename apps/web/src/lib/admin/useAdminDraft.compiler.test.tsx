import { resolve } from "node:path";
import * as React from "react";
import * as compilerRuntime from "react/compiler-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@/test";
import { loadReactCompiledModule } from "@/test/reactCompiler";
import { AdminDraftStore } from "./adminDraftStore";

const adminDir = resolve(import.meta.dirname);

const compiledContext = loadReactCompiledModule<typeof import("./adminDraftContext")>(
  resolve(adminDir, "adminDraftContext.ts"),
  {
    react: React,
    "react/compiler-runtime": compilerRuntime,
  },
);

const compiledDraft = loadReactCompiledModule<typeof import("./useAdminDraft")>(
  resolve(adminDir, "useAdminDraft.ts"),
  {
    react: React,
    "react/compiler-runtime": compilerRuntime,
    "./adminDraftContext": compiledContext,
    "./adminDraftStore": { AdminDraftStore },
  },
);

afterEach(() => {
  cleanup();
});

describe("useAdminDraft and useAdminDraftAuthority under React Compiler", () => {
  it("updates rendered value, dirty state, discard, acknowledgement, and conflict review", () => {
    const store = new AdminDraftStore();
    store.bind({ apiUrl: "https://a.test", actorId: "admin-1", role: "admin" });

    function DraftForm({ baselineValue }: { baselineValue: string }) {
      const draft = compiledDraft.useAdminDraft({
        id: "system-settings",
        baseline: { title: baselineValue },
        editableKeys: ["title"],
        signature: "v1",
      });

      return (
        <div>
          <span data-testid="value">{String(draft.values.title ?? "")}</span>
          <span data-testid="dirty">{String(draft.dirty)}</span>
          <span data-testid="conflicts">{draft.conflicts.join(",")}</span>
          <button type="button" onClick={() => draft.setValues({ title: "after" })}>
            Edit
          </button>
          <button type="button" onClick={() => draft.discard()}>
            Discard
          </button>
          <button type="button" onClick={() => draft.acknowledge({ title: "after" })}>
            Acknowledge
          </button>
          <button type="button" onClick={() => draft.keepEdits()}>
            Keep edits
          </button>
        </div>
      );
    }

    const view = render(
      <compiledContext.AdminDraftContext.Provider value={store}>
        <DraftForm baselineValue="before" />
      </compiledContext.AdminDraftContext.Provider>,
    );

    expect(screen.getByTestId("value")).toHaveTextContent("before");
    expect(screen.getByTestId("dirty")).toHaveTextContent("false");

    // Edit: must update displayed value and dirty flag even when memoized by React Compiler.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByTestId("value")).toHaveTextContent("after");
    expect(screen.getByTestId("dirty")).toHaveTextContent("true");

    // Conflict reconciliation: external baseline change while dirty surfaces conflict.
    view.rerender(
      <compiledContext.AdminDraftContext.Provider value={store}>
        <DraftForm baselineValue="remote" />
      </compiledContext.AdminDraftContext.Provider>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("after");
    expect(screen.getByTestId("conflicts")).toHaveTextContent("title");

    fireEvent.click(screen.getByRole("button", { name: "Keep edits" }));
    expect(screen.getByTestId("conflicts")).toHaveTextContent("");
    expect(screen.getByTestId("dirty")).toHaveTextContent("true");

    // Acknowledge commits the edited value as the new baseline.
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
    expect(screen.getByTestId("value")).toHaveTextContent("after");
    expect(screen.getByTestId("dirty")).toHaveTextContent("false");

    // Edit again and discard returns to the baseline.
    view.rerender(
      <compiledContext.AdminDraftContext.Provider value={store}>
        <DraftForm baselineValue="before" />
      </compiledContext.AdminDraftContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByTestId("value")).toHaveTextContent("after");
    expect(screen.getByTestId("dirty")).toHaveTextContent("true");

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByTestId("value")).toHaveTextContent("before");
    expect(screen.getByTestId("dirty")).toHaveTextContent("false");
  });

  it("updates useAdminDraftAuthority when the store owner or generation changes", () => {
    const store = new AdminDraftStore();

    function AuthorityView() {
      const authority = compiledContext.useAdminDraftAuthority();
      return (
        <div>
          <span data-testid="actor">{authority.owner?.actorId ?? "none"}</span>
          <span data-testid="generation">{String(authority.generation)}</span>
        </div>
      );
    }

    render(
      <compiledContext.AdminDraftContext.Provider value={store}>
        <AuthorityView />
      </compiledContext.AdminDraftContext.Provider>,
    );

    expect(screen.getByTestId("actor")).toHaveTextContent("none");
    expect(screen.getByTestId("generation")).toHaveTextContent("0");

    act(() => {
      store.bind({ apiUrl: "https://a.test", actorId: "admin-a", role: "admin" });
    });
    expect(screen.getByTestId("actor")).toHaveTextContent("admin-a");
    expect(screen.getByTestId("generation")).toHaveTextContent("1");

    act(() => {
      store.clear();
    });
    expect(screen.getByTestId("generation")).toHaveTextContent("2");
  });
});
