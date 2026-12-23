// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseHtmlFragment } from "./html-fragment";
import { parseHtmlFragment as parseInBrowser } from "./html-fragment.browser";
import type { HtmlNode } from "./html-tree";

const plain = (nodes: HtmlNode[]): unknown[] =>
  nodes.map((node) =>
    typeof node === "string"
      ? node
      : [node.tagName, Object.fromEntries(node.attributes), plain(node.children)],
  );
const read = (parse: typeof parseHtmlFragment, html: string) => {
  const { nodes, endsInsideTag } = parse(html);
  return { nodes: plain(nodes), endsInsideTag };
};

describe.each([
  ["without a DOM", parseHtmlFragment],
  ["in a browser", parseInBrowser],
])("parseHtmlFragment %s", (_name, parse) => {
  it("returns text and elements with their attributes, and drops comments", () => {
    expect(
      read(parse, '© <a href="https://example.org/?a=1&amp;b=2" HREF="x">A &amp; B</a><!-- no -->'),
    ).toEqual({
      nodes: ["© ", ["a", { href: "https://example.org/?a=1&b=2" }, ["A & B"]]],
      endsInsideTag: false,
    });
  });

  it.each([
    ['Notice <a href="https://example.org"', true],
    ["Notice <a", true],
    ["Notice <a href='x", true],
    ["Notice <a href=x /", true],
    ["Notice </a ", true],
    ["<title>Notice</title ", true],
    ["Notice", false],
    ["Notice <", false],
    ["Notice </", false],
    ["a < b", false],
    ['<a href="x">Notice', false],
    ["Notice <!-- open", false],
    ["Notice <!", false],
    ["<textarea>Notice <a", false],
    ["<script>Notice", false],
    ["<template><b>Notice", false],
    ["<svg><![CDATA[Notice", false],
  ])("tells whether %j ends inside a tag", (html, expected) => {
    expect(parse(html).endsInsideTag).toBe(expected);
  });

  it("reads deeply nested input", () => {
    let depth = 0;
    const { nodes } = parse(`${"<i>".repeat(500)}x`);
    for (let level: HtmlNode[] | undefined = nodes; level; depth++) {
      const child: HtmlNode | undefined = level[0];
      level = typeof child === "object" ? child.children : undefined;
    }
    expect(depth).toBe(501);
  });
});

// Without `noscript`: jsdom reads its content as text, browsers do not in a
// document that cannot run scripts.
it("reads the same nodes with and without a DOM", () => {
  const pieces = [
    "©",
    " A &amp; B ",
    "&nbsp;",
    "<",
    ">",
    "</",
    '"',
    "<a ",
    'href="https://example.org/x"',
    "<a href='https://example.org'>",
    "</a>",
    "<code>",
    "</code>",
    '<span style="display:none">',
    "</span>",
    "<!--",
    "-->",
    "<p>",
    "<table><td>",
    "<script>",
    "</script>",
    "<template>",
    "</template>",
    '<svg><a xlink:href="https://example.org">',
    "</svg>",
    "<title>",
    "</title>",
    "\r\n",
  ];
  let seed = 7;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  for (let round = 0; round < 3000; round++) {
    const html = Array.from({ length: 1 + random(8) }, () => pieces[random(pieces.length)]).join(
      "",
    );
    expect(read(parseInBrowser, html), html).toEqual(read(parseHtmlFragment, html));
  }
});
