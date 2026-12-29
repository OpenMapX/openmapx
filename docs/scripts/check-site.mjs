// The image builds from docs/ alone. Only verification needs the full checkout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const docs = fileURLToPath(new URL("../", import.meta.url));
const build = new URL("../build/", import.meta.url);
const origin = "https://docs.openmapx.org";
const marker = "content-revision.txt";

function revision() {
  const inputs = globSync(
    [
      "docs/**/*.{md,mdx}",
      "src/**/*.{css,json,tsx}",
      "static/systemd/*",
      "sidebars.ts",
      "docusaurus.config.ts",
      "scripts/redirects.mjs",
    ],
    { cwd: docs },
  );
  const hash = createHash("sha256");
  for (const file of inputs.sort()) {
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(new URL("../" + file, import.meta.url)))
      .update("\0");
  }
  return hash.digest("hex");
}

function helpLinks() {
  // Read literal links from their owners rather than maintaining a second list.
  const urls = execFileSync(
    "git",
    [
      "grep",
      "-hoE",
      "https://docs\\.openmapx\\.org/[-[:alnum:]_./#]+",
      "--",
      "README.md",
      "SUPPORT.md",
      "release-notes/*.md",
      "packages/**/README.md",
      "packages/cli/src/**/*.ts",
      "apps/web/src/**/*.tsx",
      "apps/web/src/**/*.ts",
      ":!*test*",
    ],
    { cwd: new URL("../../", import.meta.url), encoding: "utf8" },
  );
  const pages = new Map();
  for (const link of urls.trim().split("\n")) {
    const { pathname, hash } = new URL(link);
    const page = pathname.replace(/^\/|\/$/g, "");
    if (!pages.has(page)) pages.set(page, new Set());
    if (hash) pages.get(page).add(hash.slice(1));
  }
  return pages;
}

async function read(path, published) {
  try {
    if (!published) return readFileSync(new URL(path, build), "utf8");
    const response = await fetch(origin + "/" + path, {
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.text();
  } catch (error) {
    console.error(`/${path}: ${error.message}`);
    process.exitCode = 1;
    return null;
  }
}

async function check(published) {
  const expected = revision();
  const actual = await read(marker, published);
  if (actual !== null && actual.trim() !== expected) {
    console.error(`Content differs from this checkout. Expected ${expected} in /${marker}`);
    process.exitCode = 1;
  }
  const pages = helpLinks();
  for (const [page, anchors] of pages) {
    const html = await read(page + (published ? "/" : "/index.html"), published);
    if (html === null) continue;
    // A proxy can return the homepage for a missing guide with status 200.
    const canonical = html.match(
      /<link\b[^>]*\brel=["']?canonical["']?\s[^>]*\bhref=["']?([^\s"'>]+)/i,
    )?.[1];
    if (!html.includes("<article") || canonical?.replace(/\/$/, "") !== origin + "/" + page) {
      console.error(
        `/${page} did not return the expected guide (canonical: ${canonical ?? "missing"})`,
      );
      process.exitCode = 1;
      continue;
    }
    const ids = new Set([...html.matchAll(/\sid=["']?([^\s"'>]+)/g)].map((match) => match[1]));
    for (const anchor of anchors) {
      if (ids.has(anchor)) continue;
      console.error(`Missing heading /${page}/#${anchor}`);
      process.exitCode = 1;
    }
  }
  console.log(`Checked ${pages.size} help destinations in ${published ? origin : build.href}`);
}

const mode = process.argv[2];
if (mode === "--stamp") writeFileSync(new URL(marker, build), revision() + "\n");
else if (mode === "--published" || mode === undefined) await check(mode === "--published");
else throw new Error("Usage: node docs/scripts/check-site.mjs [--published | --stamp]");
