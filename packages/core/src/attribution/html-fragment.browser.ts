import { type HtmlFragment, type HtmlNode, toHtmlNodes } from "./html-tree";

/**
 * Parses an HTML fragment with the browser's own parser, so that pages do not
 * carry one. Nothing in it runs or loads: it belongs to a document that is not
 * shown. Such a document also makes every browser read `noscript` content alike.
 */
export function parseHtmlFragment(html: string): HtmlFragment {
  return { nodes: parse(html), endsInsideTag: html.includes("<") && endsInsideTag(html) };
}

let inertDocument: Document | undefined;

const END_MARKER = "openmapx-end-of-credit";

/**
 * The DOM does not report parse errors. A comment appended to the input ends up
 * as a comment, or as text of an element or comment that was never closed. Only
 * an open tag swallows it.
 */
function endsInsideTag(html: string): boolean {
  let found = false;
  parse(`${html}<!--${END_MARKER}-->`, (text) => {
    found ||= text.includes(END_MARKER);
  });
  return !found;
}

function parse(html: string, onText?: (text: string) => void): HtmlNode[] {
  inertDocument ??= document.implementation.createHTMLDocument("");
  const template = inertDocument.createElement("template");
  template.innerHTML = html;
  return toHtmlNodes<Node>(template.content.childNodes, (node) => {
    if (node instanceof Comment) {
      onText?.(node.data);
      return undefined;
    }
    if (node instanceof Text) {
      onText?.(node.data);
      return node.data;
    }
    if (!(node instanceof Element)) return undefined;
    return {
      tagName: node.localName,
      attributes: Array.from(
        node.attributes,
        ({ localName, value }) => [localName, value] as const,
      ),
      children: node instanceof HTMLTemplateElement ? node.content.childNodes : node.childNodes,
    };
  });
}
