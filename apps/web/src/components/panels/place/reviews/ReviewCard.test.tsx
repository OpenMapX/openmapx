import type { Review } from "@openmapx/core";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewCard } from "./ReviewCard";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));

vi.mock("@openmapx/mangrove-client", () => ({
  fingerprintPem: () => "fingerprint",
}));

const reviewBase: Review = {
  id: "review-1",
  subject: { lat: 50, lng: 6, name: "Test place" },
  author: { kid: "public-key", nickname: "Reviewer" },
  createdAt: "2026-08-04T12:00:00.000Z",
};

function renderReviewImage(src: string, previewSrc?: string): string {
  const existingStyles = new Set(document.head.querySelectorAll("style"));
  const image = { src, previewSrc, label: "Review image" };
  const { container } = render(<ReviewCard review={{ ...reviewBase, images: [image] }} />);
  const emittedStyles = [...document.head.querySelectorAll("style")]
    .filter((style) => !existingStyles.has(style))
    .map((style) => style.textContent ?? "")
    .join("\n");
  return `${container.innerHTML}\n${emittedStyles}`;
}

afterEach(() => cleanup());

describe("ReviewCard image safety", () => {
  it("uses the display reference only for the proxied thumbnail", () => {
    const src = "https://files.mangrove.reviews/photo";
    const preview = `${src}#omx=reviews-mangrove.example`;
    const markup = renderReviewImage(src, preview);
    expect(markup).toContain(`/api/image-proxy?url=${encodeURIComponent(preview)}`);
    expect(markup).toContain(`href="${src}"`);
  });

  it("routes an https review image through the backend proxy", () => {
    const markup = renderReviewImage("https://images.example/review.png");

    expect(markup).toContain("/api/image-proxy?url=https%3A%2F%2Fimages.example%2Freview.png");
    expect(markup).not.toContain('url("https://images.example/review.png")');
  });

  it("routes a protocol-relative review image through the backend proxy", () => {
    const markup = renderReviewImage("//cdn.example/shared-review.png");

    expect(markup).toContain("/api/image-proxy?url=https%3A%2F%2Fcdn.example%2Fshared-review.png");
    expect(markup).not.toContain('url("//cdn.example');
  });

  it("drops a relative review image instead of rendering it in CSS", () => {
    const markup = renderReviewImage("/uploads/review.png");

    expect(markup).not.toContain("background-image");
    expect(markup).not.toContain("uploads/review.png");
  });

  it("drops a CSS-breakout image instead of serializing attacker CSS", () => {
    const markup = renderReviewImage('x"); } body { background: red; } a { content: url("');

    expect(markup).not.toContain("background-image");
    expect(markup).not.toContain("body {");
  });

  it("does not make a javascript image source an anchor href", () => {
    const markup = renderReviewImage("javascript:alert(1)");

    expect(markup).not.toContain('href="javascript:');
  });
});
