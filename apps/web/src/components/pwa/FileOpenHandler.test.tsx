import { en } from "@openmapx/i18n";
import { act, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { importGeoFromFile } from "@/lib/importGeoFile";
import { FileOpenHandler } from "./FileOpenHandler";

vi.mock("@/lib/importGeoFile", () => ({ importGeoFromFile: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it("says why a file handed over by the system is not shown", async () => {
  let open: (params: { files: unknown[] }) => void = () => {};
  vi.stubGlobal("launchQueue", {
    setConsumer: (consumer: typeof open) => {
      open = consumer;
    },
  });
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <FileOpenHandler />
    </NextIntlClientProvider>,
  );
  const file = new File([], "day.gpx");
  vi.mocked(importGeoFromFile).mockResolvedValueOnce(null);
  await act(async () => open({ files: [{ getFile: async () => file }] }));
  expect(importGeoFromFile).toHaveBeenCalledExactlyOnceWith(file);
  expect(screen.queryByRole("alert")).toBeNull();

  vi.mocked(importGeoFromFile).mockResolvedValueOnce("importTooLarge");
  await act(async () => open({ files: [{ getFile: async () => file }] }));
  expect(screen.getByRole("alert")).toHaveTextContent(en.menu.importTooLarge);

  await act(async () => open({ files: [{ getFile: () => Promise.reject(new Error("gone")) }] }));
  expect(screen.getByRole("alert")).toHaveTextContent(en.menu.importFailed);
});
