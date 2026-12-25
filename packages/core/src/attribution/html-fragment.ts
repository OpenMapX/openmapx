import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
import { type HtmlFragment, toHtmlNodes } from "./html-tree";

/**
 * Parses an HTML fragment where the platform has no HTML parser. Browser
 * bundles get `html-fragment.browser.ts` instead, through the `#html-fragment`
 * import in package.json; both must return the same nodes.
 */
export function parseHtmlFragment(html: string): HtmlFragment {
  let endsInsideTag = false;
  const fragment = parseFragment(html, {
    // As in a browser's inert fragment, `noscript` content is ordinary content.
    scriptingEnabled: false,
    onParseError: (error) => {
      if (error.code === "eof-in-tag") endsInsideTag = true;
    },
  });
  return { nodes: toHtmlNodes(fragment.childNodes, readNode), endsInsideTag };
}

function readNode(node: DefaultTreeAdapterTypes.ChildNode) {
  if ("value" in node) return node.value;
  if (!("tagName" in node)) return undefined;
  return {
    tagName: node.tagName,
    attributes: node.attrs.map(({ name, value }) => [name, value] as const),
    children: "content" in node ? node.content.childNodes : node.childNodes,
  };
}
