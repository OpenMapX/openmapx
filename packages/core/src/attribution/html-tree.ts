/** The part of parsed HTML that credits read: text and elements, never comments. */
export type HtmlNode = string | HtmlElement;

export interface HtmlElement {
  /** Lower case for HTML elements. */
  tagName: string;
  /** By name without a namespace prefix; the first of equal names. */
  attributes: ReadonlyMap<string, string>;
  children: HtmlNode[];
}

export interface HtmlFragment {
  nodes: HtmlNode[];
  /** The input ended inside a tag, which the HTML standard drops without a trace. */
  endsInsideTag: boolean;
}

interface ParsedElement<Node> {
  tagName: string;
  attributes: Iterable<readonly [name: string, value: string]>;
  children: Iterable<Node>;
}

/**
 * Copies a parser's own nodes. `read` returns text, an element, or nothing for
 * a node to leave out. Iterative, because providers decide the nesting depth.
 */
export function toHtmlNodes<Node>(
  nodes: Iterable<Node>,
  read: (node: Node) => string | ParsedElement<Node> | undefined,
): HtmlNode[] {
  const result: HtmlNode[] = [];
  const pending = [{ from: nodes, to: result }];
  for (let list = pending.pop(); list; list = pending.pop()) {
    for (const node of list.from) {
      const content = read(node);
      if (content === undefined) continue;
      if (typeof content === "string") {
        list.to.push(content);
        continue;
      }
      const attributes = new Map<string, string>();
      for (const [name, value] of content.attributes)
        if (!attributes.has(name)) attributes.set(name, value);
      const children: HtmlNode[] = [];
      list.to.push({ tagName: content.tagName, attributes, children });
      pending.push({ from: content.children, to: children });
    }
  }
  return result;
}
