#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: subprocess-only synthetic systems use a private test state path.
// Executable synthetic external systems for the real release IO adapter. Never contacts a service.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const path = process.env.SYNTHETIC_STATE;
const state = JSON.parse(readFileSync(path, "utf8"));
const args = process.argv.slice(2);
const command = basename(process.argv[1]);
const save = () => writeFileSync(path, JSON.stringify(state));
const out = (value) => {
  save();
  console.log(typeof value === "string" ? value : JSON.stringify(value));
};
const fail = (message) => {
  save();
  console.error(message);
  process.exit(1);
};
state.calls.push({ command, args });
function mutate(point) {
  if (state.mutation?.point !== point) return;
  const { field } = state.mutation;
  if (field === "readiness.json") state.release.assets[field] += " ";
  else state.release[field] += " changed";
  delete state.mutation;
}
function allReleases() {
  const list = [];
  if (state.release) list.push(state.release);
  if (Array.isArray(state.extraReleases)) list.push(...state.extraReleases);
  return list;
}
function formatRelease(item) {
  if (!item) return null;
  const base = item.id === 42 ? 100 : item.id * 100;
  return {
    ...item,
    assets: Object.entries(item.assets).map(([name, bytes], i) => ({
      name,
      id: base + i,
      size: Buffer.byteLength(bytes),
    })),
  };
}
function releaseById(id) {
  return allReleases().find((item) => item.id === id) ?? null;
}
if (command === "gh") {
  if (args[0] === "release") {
    out({ verified: true });
  } else {
    const uploadPrefix = "https://uploads.github.com/";
    const endpoint = args[1].startsWith(uploadPrefix)
      ? args[1].slice(uploadPrefix.length)
      : args[1];
    if (endpoint !== "repos/OpenMapX/openmapx" && !endpoint.startsWith("repos/OpenMapX/openmapx/"))
      fail("Unsupported synthetic endpoint");
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    if (state.authError && endpoint.includes("/releases?"))
      fail(`HTTP ${state.authError}: inaccessible releases`);
    const input = args.includes("--input")
      ? readFileSync(
          args[args.indexOf("--input") + 1] === "-" ? 0 : args[args.indexOf("--input") + 1],
          "utf8",
        )
      : "";
    const body = input && !endpoint.includes("/assets?") ? JSON.parse(input) : null;
    if (endpoint.endsWith("/environments/named-release"))
      out({
        protection_rules: [
          {
            type: "required_reviewers",
            prevent_self_review: false,
            reviewers: [
              { type: "User", reviewer: { id: 37375186 } },
              ...(state.extraReviewer ? [{ type: "Team", reviewer: { id: 42 } }] : []),
            ],
          },
        ],
        deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
      });
    else if (endpoint.endsWith("/deployment-branch-policies"))
      out({ branch_policies: [{ name: "main", type: "branch" }] });
    else if (endpoint === "repos/OpenMapX/openmapx")
      out({ default_branch: "main", permissions: { push: true } });
    else if (endpoint.includes("/git/trees/"))
      out({
        truncated: false,
        tree: [
          {
            path: ".github/workflows/ci.yml",
            type: "blob",
            sha:
              endpoint.includes(state.input.run.head_sha) || !state.parityMismatch
                ? "1".repeat(40)
                : "2".repeat(40),
          },
        ],
      });
    else if (endpoint.endsWith("/git/ref/heads/main"))
      out({ object: { sha: "f".repeat(40), type: "commit" } });
    else if (endpoint.includes("/actions/runs/")) {
      const attempt = Number(endpoint.match(/attempts\/(\d+)/)?.[1] ?? state.latestAttempt);
      const run = {
        ...state.input.run,
        run_attempt: attempt,
        conclusion: attempt === 3 ? "failure" : "success",
      };
      if (endpoint.includes("/jobs")) out([{ jobs: state.input.jobs }]);
      else out(run);
    } else if (endpoint.includes("/contents/")) {
      const { lock, journal, sql } = state.input.migrations;
      const tag = endpoint.match(/\/([a-z0-9_]+)\.sql\?/)?.[1];
      const bytes = tag
        ? sql[tag]
        : endpoint.includes("released-migrations.json")
          ? JSON.stringify(lock)
          : endpoint.includes("_journal.json")
            ? JSON.stringify(journal)
            : endpoint.includes("product-release.json")
              ? JSON.stringify(state.input.configuration)
              : state.input.notes;
      out({
        type: "file",
        size: bytes.length,
        encoding: "base64",
        content: Buffer.from(bytes).toString("base64"),
      });
    } else if (endpoint.includes("/git/ref/tags/")) {
      const tagName = endpoint.split("/git/ref/tags/")[1];
      const sha =
        state.tags?.[tagName] ??
        (tagName === state.release?.tag_name
          ? state.tag
          : state.tag && !state.tags
            ? state.tag
            : undefined);
      if (!sha) fail("HTTP 404");
      else out({ object: { type: "commit", sha } });
    } else if (endpoint.endsWith("/git/refs") && method === "POST") {
      const tagName = body.ref.replace(/^refs\/tags\//, "");
      state.tags ??= {};
      state.tags[tagName] = body.sha;
      if (!state.tag || tagName === state.release?.tag_name) state.tag = body.sha;
      out({});
    } else if (endpoint.includes("/releases/assets/")) {
      const assetId = Number(endpoint.split("/").at(-1));
      let bytes;
      for (const item of allReleases()) {
        const base = item.id === 42 ? 100 : item.id * 100;
        const values = Object.values(item.assets);
        if (assetId >= base && assetId < base + values.length) {
          bytes = values[assetId - base];
          break;
        }
      }
      if (bytes === undefined) fail("HTTP 404");
      save();
      process.stdout.write(bytes);
    } else if (endpoint.includes("/releases/tags/")) {
      const tagName = endpoint.split("/releases/tags/")[1];
      const found = allReleases().find((item) => item.tag_name === tagName && !item.draft);
      if (!found) fail("HTTP 404");
      else out(formatRelease(found));
    } else if (/\/releases\?/.test(endpoint)) out([[], allReleases().map(formatRelease)]);
    else if (endpoint.endsWith("/releases") && method === "POST") {
      if (state.parityMismatch) fail("HTTP 403: workflow permission required");
      const id = state.release ? 42 + (state.extraReleases?.length ?? 0) + 1 : 42;
      const created = {
        id,
        html_url: `https://example.invalid/draft/${id}`,
        tag_name: body.tag_name,
        target_commitish: body.target_commitish,
        name: body.name,
        body: body.body,
        draft: body.draft ?? true,
        prerelease: body.prerelease ?? true,
        assets: {},
      };
      if (id === 42) state.release = created;
      else {
        state.extraReleases ??= [];
        state.extraReleases.push(created);
      }
      out(formatRelease(created));
    } else if (/\/releases\/(\d+)\/assets\?/.test(endpoint) && method === "POST") {
      const id = Number(endpoint.match(/\/releases\/(\d+)\/assets\?/)[1]);
      const target = releaseById(id);
      if (!target) fail("HTTP 404");
      target.assets[decodeURIComponent(endpoint.split("name=")[1])] = input;
      out({});
    } else if (/\/releases\/(\d+)$/.test(endpoint) && method === "PATCH") {
      if (state.parityMismatch) fail("HTTP 403: workflow permission required");
      const id = Number(endpoint.match(/\/releases\/(\d+)$/)[1]);
      const target = releaseById(id);
      if (!target) fail("HTTP 404");
      target.draft = body.draft ?? false;
      if (body.prerelease !== undefined) target.prerelease = body.prerelease;
      if (body.make_latest !== undefined) target.make_latest = body.make_latest;
      target.immutable = true;
      state.tags ??= {};
      state.tags[target.tag_name] = target.target_commitish;
      if (id === 42) state.tag = target.target_commitish;
      state.published++;
      out(formatRelease(target));
    } else if (/\/releases\/(\d+)$/.test(endpoint)) {
      const id = Number(endpoint.match(/\/releases\/(\d+)$/)[1]);
      const target = releaseById(id);
      if (!target) fail("HTTP 404");
      out(formatRelease(target));
    } else fail(`Unsupported synthetic gh endpoint ${endpoint}`);
  }
} else if (command === "docker") {
  if (args[0] === "pull") out("pulled");
  else if (args[0] === "image") out(args.at(-1).split("@")[1]);
  else if (args[0] === "create") {
    state.containerDigest = args[1];
    out("a".repeat(64));
  } else if (args[0] === "cp") {
    writeFileSync(args.at(-1), JSON.stringify(state.manifests[state.containerDigest]));
    out("");
  } else if (args[0] === "rm") out("");
  else if (args[0] === "run") {
    // The release image's CLI printing its launcher, run as the launcher runs it.
    const image = args[9];
    const expected = [
      "run",
      "--rm",
      "--pull",
      "never",
      "--network",
      "none",
      "--read-only",
      "--entrypoint",
      "/sbin/tini",
      image,
      "--",
      "node",
      "/app/packages/cli/dist/cli.mjs",
      "launcher",
      "print",
      "--image",
      image,
    ];
    if (JSON.stringify(args) !== JSON.stringify(expected)) fail("Unsupported synthetic docker run");
    save();
    process.stdout.write(`#!/bin/sh\nset -eu\nBOOTSTRAP_IMAGE='${image}'\nexit 0\n`);
  } else if (args[1] === "build") {
    const tag = args[args.indexOf("--tag") + 1];
    const manifestBytes = readFileSync(join(args.at(-1), "release-manifest.json"), "utf8");
    const manifest = JSON.parse(manifestBytes);
    const defaultDigest = `sha256:${"e".repeat(64)}`;
    const digest =
      !state.manifests[defaultDigest] ||
      manifest.release === `v${state.input.configuration.version}`
        ? defaultDigest
        : `sha256:${createHash("sha256").update(manifestBytes).digest("hex")}`;
    state.registry[tag] = digest;
    state.manifests[digest] = manifest;
    out("");
  } else if (args[2] === "inspect") {
    const digest = state.registry[args[3]];
    if (!digest) fail("manifest unknown");
    out(digest);
  } else if (args[2] === "create") {
    const tag = args[args.indexOf("--tag") + 1];
    if (tag.endsWith(":preview") && state.previewFailure) fail("synthetic preview outage");
    state.registry[tag] = args.at(-1).split("@")[1];
    mutate("tag");
    out("");
  } else fail("Unsupported synthetic docker command");
} else if (command === "trivy") {
  mutate("scan");
  out("passed");
} else fail(`Unsupported synthetic command ${command}`);
