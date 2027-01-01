import { describe, expect, it } from "vitest";
import { robotsAllow } from "./robots-txt";

const allowed = (robots: string, path = "/") => robotsAllow(robots, "Open-MapX", path);

describe("robotsAllow", () => {
  it("allows a site without rules for us", () => {
    expect(allowed("")).toBe(true);
    expect(allowed("<html>Not found</html>")).toBe(true);
    expect(allowed("User-agent: *\nDisallow:")).toBe(true);
    expect(allowed("User-agent: OtherBot\nDisallow: /")).toBe(true);
  });

  it("reads comments, a byte order mark and any line ending", () => {
    for (const eol of ["\n", "\r", "\r\n"])
      expect(allowed(["\uFEFFUser-agent: * # all", "Disallow: / # no"].join(eol))).toBe(false);
  });

  it("shares rules between consecutive user agents and starts a new group after a rule", () => {
    expect(allowed("User-agent: *\nUser-agent: OtherBot\nDisallow: /")).toBe(false);
    expect(allowed("User-agent: *\nDisallow: /admin\nUser-agent: OtherBot\nDisallow: /")).toBe(
      true,
    );
  });

  it("prefers the group that names us over the one for everyone", () => {
    expect(allowed("User-agent: *\nDisallow: /\n\nUser-agent: open-mapx/1.0\nAllow: /")).toBe(true);
    expect(allowed("User-agent: Open-MapX\nDisallow: /\n\nUser-agent: *\nAllow: /")).toBe(false);
    expect(allowed("User-agent: Open-MapX\nDisallow:\n\nUser-agent: *\nDisallow: /")).toBe(true);
  });

  it("lets the longest matching rule decide and allows a tie", () => {
    const robots = "User-agent: *\nDisallow: /hotels\nAllow: /hotels/berlin";
    expect(allowed(robots, "/hotels/hamburg")).toBe(false);
    expect(allowed(robots, "/hotels/berlin/mitte")).toBe(true);
    expect(allowed("User-agent: *\nDisallow: /a\nAllow: /a", "/a")).toBe(true);
  });

  it("supports wildcards and the end of the path", () => {
    const robots = "User-agent: *\nDisallow: /*?session=\nDisallow: /*.php$\nDisallow: /a*b*c";
    expect(allowed(robots, "/menu?session=1")).toBe(false);
    expect(allowed(robots, "/index.php")).toBe(false);
    expect(allowed(robots, "/index.php5")).toBe(true);
    expect(allowed(robots, "/a-b-c-d")).toBe(false);
    expect(allowed(robots, "/a-c-b")).toBe(true);
    expect(allowed("User-agent: *\nDisallow: /$", "/")).toBe(false);
    expect(allowed("User-agent: *\nDisallow: /$", "/menu")).toBe(true);
    expect(allowed("User-agent: *\nDisallow: /ab*b$", "/ab")).toBe(true);
  });

  it("stays fast on a pattern built to backtrack", () => {
    const robots = `User-agent: *\nDisallow: /${"a*".repeat(20_000)}b$`;
    const started = performance.now();
    expect(allowed(robots, `/${"a".repeat(2_000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
