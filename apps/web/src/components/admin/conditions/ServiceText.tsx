import type { ReactNode } from "react";

/**
 * What the service says about a code it gives: in the reader's language where
 * the page knows the code, and otherwise in the service's own English words. A
 * newer service may have codes this page does not.
 */
export function ServiceText({ text, message }: { text: string; message: string }): ReactNode {
  return text || <span lang="en">{message}</span>;
}
