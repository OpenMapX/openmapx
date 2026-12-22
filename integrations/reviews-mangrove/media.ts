import type { ReviewImage } from "@openmapx/provider-kit/reviews";

type Preview = (src: string) => string | undefined;
let preview: Preview | undefined;
export function installMangrovePreview(project: Preview) {
  preview = project;
}

// Never accept a display reference from the author or replace the published URL.
export function reviewImage(src: string, label?: string): ReviewImage & { previewSrc?: string } {
  const previewSrc = preview?.(src);
  return { src, ...(label !== undefined && { label }), ...(previewSrc && { previewSrc }) };
}
