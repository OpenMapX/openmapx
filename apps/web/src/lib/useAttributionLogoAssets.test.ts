import { expect, it } from "vitest";
import { resolveAttributionLogos } from "./useAttributionLogoAssets";

it("keeps a second destination or dark variant even when the light file is the same", () => {
  const logos = resolveAttributionLogos(
    ["source:a", "source:b", "source:c", "source:a"],
    (ref) => ({
      name: "Team",
      href: ref === "source:b" ? "https://b.example/" : "https://a.example/",
      src: "/credit.png",
      darkSrc: ref === "source:c" ? "/dark.png" : undefined,
    }),
  );
  expect(logos.map((logo) => logo.ref)).toEqual(["source:a", "source:b", "source:c"]);
});
