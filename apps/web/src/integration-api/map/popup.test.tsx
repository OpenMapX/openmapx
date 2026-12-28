import { expect, it } from "vitest";
import { PopupCard } from "@/integration-api/components/PopupCard";
import { render } from "@/test";
import { buildPopup, buildPopupStack } from "./popup";

const text = '<img src=x onerror="bad()"> & A';
const href = "https://example.org/details?a=1&b=2";
const content = {
  title: text,
  figure: { text, color: "#ffff00" },
  subtitle: text,
  tags: [{ text, color: 'red" onclick="bad()' }],
  rows: [{ label: text, value: text }],
  facts: [text],
  text,
  notes: [text],
  links: [
    { label: text, href },
    { label: "HTTP", href: "http://example.org" },
    ...["javascript:bad()", "data:text/html,test", "//example.org", "mailto:user@example.org"].map(
      (href) => ({ label: "Unsafe", href }),
    ),
  ],
};
it.each(["html", "react"])("escapes popup fields once and limits %s links to web pages", (kind) => {
  const root =
    kind === "react"
      ? render(
          <PopupCard {...content}>
            <strong>Credit</strong>
          </PopupCard>,
        ).container
      : document.createElement("div");
  if (kind === "html") root.innerHTML = buildPopup(content, "<strong>Credit</strong>");
  expect(root.querySelector("img, [onclick]")).toBeNull();
  expect(root.querySelector(".omx-overlay-popup__dot")).toBeNull();
  expect(root.textContent?.split(text)).toHaveLength(11);
  expect(root.querySelector("strong")).toHaveTextContent("Credit");
  expect(root.textContent).not.toContain("Unsafe");
  expect([...root.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
    href,
    "http://example.org",
  ]);
  expect(root.querySelector<HTMLElement>(".omx-overlay-popup__figure")?.style.color).toBe(
    "rgb(0, 0, 0)",
  );
});

it("lists several entries under their count, and shows a single one like any popup", () => {
  const root = document.createElement("div");
  root.innerHTML = buildPopupStack([content, { title: "Second" }], text);
  expect(root.querySelector("img, [onclick]")).toBeNull();
  expect(root.querySelector(".omx-overlay-popup__count")).toHaveTextContent(text);
  // MapLibre focuses the first of these.
  expect(root.querySelector("a[href], button, [tabindex]")).toBe(root.firstElementChild);
  const entries = [...root.querySelectorAll(".omx-overlay-popup__section")];
  expect(entries).toHaveLength(2);
  expect(entries[1]).toHaveTextContent("Second");

  expect(buildPopupStack([content], text)).toBe(buildPopup(content));
});
