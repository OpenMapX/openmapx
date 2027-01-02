import type { ReviewImage } from "@openmapx/provider-kit/reviews";

type Signer = (src: string, owner: string) => string | undefined;
let sign: Signer | undefined;
export function installReviewImageSigner(signer: Signer) {
  sign = signer;
}

/** Reviewers write these addresses, so only Mangrove's own file host gets a preview. */
function isMangroveFile(src: string): boolean {
  const url = URL.parse(src);
  return (
    url?.origin === "https://files.mangrove.reviews" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,255}$/.test(url.pathname)
  );
}

// Never accept a display reference from the author or replace the published URL.
export function reviewImage(src: string, label?: string): ReviewImage & { previewSrc?: string } {
  const previewSrc = isMangroveFile(src) ? sign?.(src, "reviews-mangrove") : undefined;
  return { src, ...(label !== undefined && { label }), ...(previewSrc && { previewSrc }) };
}
