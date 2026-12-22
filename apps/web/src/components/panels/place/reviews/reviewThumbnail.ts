import { proxyImageUrl, type ReviewImage } from "@openmapx/core";

// Display references belong to the host, never to the public review.
export type ReviewThumbnail = ReviewImage & { previewSrc?: string };

export function proxiedThumbnailUrl({ src, previewSrc }: ReviewThumbnail): string | null {
  const target =
    typeof previewSrc === "string" && previewSrc.startsWith(`${src}#omx=`) ? previewSrc : src;
  // Only percent-encoded proxy targets are safe to interpolate into CSS.
  const proxied = proxyImageUrl(target);
  return proxied === target ? null : proxied;
}
