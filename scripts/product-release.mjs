// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: manual Actions entrypoint does not run as a cached Turbo task.
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, productVersionPattern, stableVersionPattern } from "./product-release-config.mjs";
import {
  candidateHash,
  canonicalCandidate,
  compareProductVersions,
  digestPattern,
  planProductRelease,
  productImageNames,
  sha256,
  validatePublishedReadiness,
  validateReadiness,
  validInstant,
} from "./product-release-plan.mjs";

import { promotedManifest as makePromotion, upgradeHistory } from "./product-upgrades.mjs";

const fixedAssets = [
  "candidate.json",
  "release-manifest.json",
  "INSTALL.md",
  "notes.md",
  "openmapx",
];
const promotedFixedAssets = ["release-manifest.json", "INSTALL.md", "notes.md", "openmapx"];
function main(ports) {
  assert(ports.ref === "refs/heads/main", "Named release orchestration must run on main");
}
/** The host launcher the release's own cli image prints, with that image as its bootstrap image. */
async function launcherFor(manifest, ports) {
  const image = manifest.images["cli"];
  assert(
    typeof image === "string" && /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image),
    "The release's cli image is not named by its digest",
  );
  const script = await ports.launcher(image);
  assert(
    typeof script === "string" &&
      script.startsWith("#!/bin/sh\n") &&
      script.includes(`\nBOOTSTRAP_IMAGE='${image}'\n`),
    "The cli image printed no launcher for itself",
  );
  return script;
}
function installation(manifest, rehearsal) {
  const {
    release,
    product: { upgradeOrigins },
  } = manifest;
  const guide = "https://docs.openmapx.org/install";
  const frozen = rehearsal
    ? `
## Frozen rehearsal

For the same steps before publication, use the registry metadata digest instead of the public version. Set \`OPENMAPX_RELEASE=${rehearsal.digest}\` and \`OPENMAPX_RELEASE_MANIFEST_REPOSITORY=ghcr.io/${rehearsal.owner}/release-manifest\` in the instance's \`infra/docker/.env\`.
`
    : "";
  const upgrade = upgradeOrigins.length
    ? `
## Upgrade from ${upgradeOrigins.join(", ")}

Follow the [upgrade guide](${guide}/upgrading) and verify your recovery backup. Keep the running Data Manager pin until the update replaces it. In the existing instance's \`infra/docker/.env\`, set \`OPENMAPX_RELEASE=${release}\`. Run \`openmapx update check\` in the instance directory. Verify the release ID and canonical manifest digest, then substitute both values returned by that check in the following command.

\`\`\`sh
openmapx update apply --release-id CHECKED_ID --digest MANIFEST_SHA256
\`\`\`

The registry digest cannot be used for this command. Image rollback cannot reverse database migrations.
`
    : "";
  return `# Install OpenMapX ${release}

Follow the [installation guide](${guide}/getting-started) for the private directory, domain, TLS or reverse proxy, secrets, startup and first administrator. Use the named release instructions.

Download the openmapx launcher asset and SHA256SUMS from the same release. Verify the launcher with \`sha256sum --check --ignore-missing SHA256SUMS\`. Only after seeing \`openmapx: OK\`, run \`sudo install -m 0755 openmapx /usr/local/bin/openmapx\`.

Create the instance directory with \`sudo install -d -o <account> -g <group> <instance directory>\`. Its owner needs access to the Docker socket. Run \`openmapx init <instance directory>\` as that account, or use \`sudo openmapx init <instance directory>\` to run as the owner.

In the instance's \`infra/docker/.env\`, fill in POSTGRES_PASSWORD and BETTER_AUTH_SECRET and set \`OPENMAPX_RELEASE=${release}\` for the published version. Run \`openmapx compose release\` in the instance directory, check \`openmapx compose release --status\` and continue with the guide.
${upgrade}${frozen}`;
}
function assetsFor(candidate, digest, notes, launcher) {
  const envelope = {
    candidate,
    candidateHash: candidateHash(candidate),
    candidateManifestDigest: digest,
  };
  const assets = {
    "INSTALL.md": installation(candidate.manifest, {
      digest,
      owner: candidate.repository.toLowerCase().split("/")[0],
    }),
    "candidate.json": `${canonicalCandidate(envelope)}\n`,
    "release-manifest.json": `${canonicalCandidate(candidate.manifest)}\n`,
    "notes.md": notes,
    openmapx: launcher,
  };
  assets.SHA256SUMS = fixedAssets.map((name) => `${sha256(assets[name])}  ${name}\n`).join("");
  return assets;
}
function promotedAssetsFor(manifest, notes, launcher) {
  const assets = {
    "INSTALL.md": installation(manifest),
    "release-manifest.json": `${canonicalCandidate(manifest)}\n`,
    "notes.md": notes,
    openmapx: launcher,
  };
  assets.SHA256SUMS = promotedFixedAssets
    .map((name) => `${sha256(assets[name])}  ${name}\n`)
    .join("");
  return assets;
}
async function advanceChannel(label, read, advance, targetTag, manifestDigest) {
  const current = await read();
  if (current) {
    assert(
      digestPattern.test(current.digest) && typeof current.version === "string",
      `Invalid ${label} identity`,
    );
    const cmp = compareProductVersions(current.version, targetTag);
    if (cmp > 0) return false;
    if (cmp === 0) {
      assert(current.digest === manifestDigest, `Conflicting existing ${label}`);
      return false;
    }
  }
  await advance({ version: targetTag, digest: manifestDigest });
  const readback = await read();
  assert(
    readback &&
      compareProductVersions(readback.version, targetTag) === 0 &&
      readback.digest === manifestDigest,
    `${label} readback mismatch`,
  );
  return true;
}
export async function prepareProductRelease({ sourceRunId }, ports) {
  main(ports);
  assert(Number.isSafeInteger(sourceRunId) && sourceRunId > 0, "Invalid source CI run ID");
  const input = await ports.producer(sourceRunId);
  assert(
    input.run.id === sourceRunId && input.repository === ports.repository,
    "Producer selection changed",
  );
  const candidate = planProductRelease(input);
  await ports.verifyTagTarget(candidate.version, candidate.sourceRevision, "check");
  const launcher = await launcherFor(candidate.manifest, ports);
  const existing = await ports.draft(candidate.version);
  if (existing?.assets["candidate.json"]) {
    const prior = JSON.parse(existing.assets["candidate.json"]);
    assert(
      prior && canonicalCandidate(prior.candidate) === canonicalCandidate(candidate),
      "Version already has conflicting candidate content; prepare a new version",
    );
    assert(existing.target === candidate.sourceRevision, "Existing release target mismatch");
    assert(
      digestPattern.test(prior.candidateManifestDigest) &&
        canonicalCandidate(await ports.extractManifest(prior.candidateManifestDigest)) ===
          canonicalCandidate(candidate.manifest),
      "Existing candidate metadata mismatch",
    );
    const expected = assetsFor(candidate, prior.candidateManifestDigest, input.notes, launcher);
    for (const [name, bytes] of Object.entries(existing.assets))
      if (name !== "readiness.json")
        assert(expected[name] === bytes, `Conflicting draft asset ${name}`);
    if (existing.draft) await ports.writeDraft({ ...existing, assets: expected });
    return {
      version: candidate.version,
      candidateHash: candidateHash(candidate),
      candidateManifestDigest: prior.candidateManifestDigest,
      draftId: existing.id,
    };
  }
  const digest = await ports.packageManifest(candidate.manifest, candidateHash(candidate));
  assert(digestPattern.test(digest), "Missing frozen candidate metadata digest");
  assert(
    canonicalCandidate(await ports.extractManifest(digest)) ===
      canonicalCandidate(candidate.manifest),
    "Staged metadata differs from candidate",
  );
  const draft = await ports.writeDraft({
    version: candidate.version,
    target: candidate.sourceRevision,
    draft: true,
    prerelease: true,
    assets: assetsFor(candidate, digest, input.notes, launcher),
  });
  return {
    version: candidate.version,
    candidateHash: candidateHash(candidate),
    candidateManifestDigest: digest,
    ...(draft.status === "owner-action-required" ? draft : { draftId: draft.id }),
  };
}
async function inspect({ version, expectedCandidateHash }, ports) {
  main(ports);
  await ports.verifyEnvironment();
  assert(
    typeof version === "string" &&
      productVersionPattern.test(version.replace(/^v/, "")) &&
      version.startsWith("v"),
    "Invalid prerelease version",
  );
  assert(/^[a-f0-9]{64}$/.test(expectedCandidateHash ?? ""), "Expected candidate hash is required");
  const draft = await ports.draft(version);
  assert(draft?.prerelease, "Missing named prerelease draft");
  assert(
    Object.keys(draft.assets).every((name) =>
      [...fixedAssets, "SHA256SUMS", "readiness.json"].includes(name),
    ),
    "Unexpected release asset",
  );
  const envelope = JSON.parse(draft.assets["candidate.json"] ?? "null");
  assert(
    envelope?.candidate && digestPattern.test(envelope.candidateManifestDigest),
    "Missing staged candidate",
  );
  const candidate = envelope.candidate;
  const source = await ports.producer(candidate.manifest?.producer?.runId, {
    attempt: candidate.manifest?.producer?.runAttempt,
    digest: candidate.producerManifestDigest,
  });
  assert(
    canonicalCandidate(planProductRelease(source)) === canonicalCandidate(candidate),
    "Candidate no longer matches eligible source evidence",
  );
  assert(
    candidate.repository === ports.repository &&
      candidate.version === version &&
      envelope.candidateHash === expectedCandidateHash &&
      candidateHash(candidate) === expectedCandidateHash,
    "Candidate identity mismatch",
  );
  assert(
    draft.target === candidate.sourceRevision && /^[a-f0-9]{40}$/.test(draft.target),
    "Draft source target mismatch",
  );
  const expected = assetsFor(
    candidate,
    envelope.candidateManifestDigest,
    draft.assets["notes.md"],
    await launcherFor(candidate.manifest, ports),
  );
  assert(
    sha256(draft.assets["notes.md"]) === candidate.notesSha256 &&
      draft.body === source.notes &&
      draft.body === draft.assets["notes.md"] &&
      draft.name === version,
    "Release public notes/name mismatch",
  );
  for (const [name, bytes] of Object.entries(expected))
    assert(draft.assets[name] === bytes, `Draft asset mismatch: ${name}`);
  assert(
    canonicalCandidate(await ports.extractManifest(envelope.candidateManifestDigest)) ===
      canonicalCandidate(candidate.manifest),
    "Frozen metadata artifact unavailable or different",
  );
  validateReadiness(
    JSON.parse(draft.assets["readiness.json"] ?? "null"),
    candidate,
    envelope.candidateManifestDigest,
  );
  await ports.verifyTagTarget(version, candidate.sourceRevision, draft.draft ? "check" : "require");
  return {
    draft,
    candidate,
    digest: envelope.candidateManifestDigest,
    approvalHash: publicationHash(draft),
  };
}
function publicationHash(draft) {
  return sha256(
    canonicalCandidate({
      id: draft.id,
      version: draft.version,
      name: draft.name,
      body: draft.body,
      prerelease: draft.prerelease,
      target: draft.target,
      assets: draft.assets,
    }),
  );
}
export async function inspectPublication(inputs, ports) {
  const result = await inspect(inputs, ports);
  return {
    version: result.candidate.version,
    approvalHash: result.approvalHash,
    candidateHash: candidateHash(result.candidate),
    candidateManifestDigest: result.digest,
    sourceRevision: result.candidate.sourceRevision,
    draftUrl:
      result.draft.url ??
      `https://github.com/${ports.repository}/releases/tag/${result.candidate.version}`,
    assets: Object.fromEntries(
      Object.entries(result.draft.assets).map(([name, bytes]) => [name, sha256(bytes)]),
    ),
    readiness: JSON.parse(result.draft.assets["readiness.json"]),
  };
}
export async function publishProductRelease(
  { version, expectedCandidateHash, approvalHash },
  ports,
) {
  const {
    draft,
    candidate,
    digest,
    approvalHash: actual,
  } = await inspect({ version, expectedCandidateHash }, ports);
  assert(
    approvalHash === actual,
    "Draft/readiness changed while owner approval was paused; inspect and approve again",
  );
  // Mandatory current policy applies to all exact images, including reused ones.
  for (const name of productImageNames) await ports.scan(candidate.manifest.images[name]);
  const imageTag = candidate.manifest.product.version;
  const aliases = productImageNames.map((name) => {
    const [image, imageDigest] = candidate.manifest.images[name].split("@");
    return [`${image}:${imageTag}`, imageDigest];
  });
  aliases.push([
    `ghcr.io/${ports.repository.toLowerCase().split("/")[0]}/release-manifest:${imageTag}`,
    digest,
  ]);
  for (const [reference, imageDigest] of aliases) {
    if (draft.draft) await ports.tag(reference, imageDigest);
    else await ports.requireAlias(reference, imageDigest);
  }
  if (draft.draft) {
    const authority = await ports.mutationAuthority(candidate.sourceRevision);
    if (authority.automated)
      await ports.verifyTagTarget(version, candidate.sourceRevision, "create");
    // Scans/tagging are slow. Bind the complete public payload again at the irreversible boundary.
    const final = await ports.draft(version, draft.id);
    assert(
      final?.draft === true && publicationHash(final) === approvalHash,
      "Draft changed during scanning/promotion; inspect and approve again",
    );
    await ports.verifyTagTarget(version, candidate.sourceRevision, "check");
    if (!authority.automated)
      return ports.ownerHandoff({
        operation: "publish",
        target: candidate.sourceRevision,
        version,
        id: draft.id,
        candidateHash: expectedCandidateHash,
        approvalHash,
        authority,
        snapshot: {
          id: final.id,
          name: final.name,
          body: final.body,
          prerelease: final.prerelease,
          target: final.target,
          assets: final.assets,
        },
        candidateManifestDigest: digest,
      });
    await ports.publish(final, candidate);
  }
  await ports.verifyPublished(version, candidate, draft);
  const current = await ports.preview();
  if (current) {
    assert(
      digestPattern.test(current.digest) && typeof current.version === "string",
      "Invalid preview identity",
    );
    if (compareProductVersions(current.version, version) > 0)
      return { published: true, previewAdvanced: false };
    if (current.version === version) {
      assert(current.digest === digest, "Conflicting existing preview");
      return { published: true, previewAdvanced: false };
    }
  }
  await ports.advancePreview({ version, digest });
  const readback = await ports.preview();
  assert(readback?.version === version && readback.digest === digest, "Preview readback mismatch");
  return { published: true, previewAdvanced: true };
}
export async function promoteProductRelease({ from, version }, ports) {
  main(ports);
  await ports.verifyEnvironment();
  const fromVersion = typeof from === "string" ? from.replace(/^v/, "") : "";
  assert(
    productVersionPattern.test(fromVersion),
    `Source release ${String(from)} is not a published prerelease`,
  );
  const targetVersion = typeof version === "string" ? version.replace(/^v/, "") : "";
  assert(
    stableVersionPattern.test(targetVersion),
    `Promotion target ${String(version)} must be a stable calendar version`,
  );
  assert(
    fromVersion.split("-")[0] === targetVersion,
    "Promotion target must be the prerelease's release version",
  );
  const fromTag = `v${fromVersion}`;
  const targetTag = `v${targetVersion}`;
  const sourceRelease = await ports.draft(fromTag);
  assert(
    sourceRelease &&
      !sourceRelease.draft &&
      sourceRelease.prerelease === true &&
      sourceRelease.immutable === true,
    `Source release ${fromTag} is not a published prerelease`,
  );
  const sourceManifestDigest = await ports.resolveManifestDigest(fromVersion);
  assert(
    digestPattern.test(sourceManifestDigest ?? ""),
    `Source release ${fromTag} is not a published prerelease`,
  );
  const sourceManifest = await ports.extractManifest(sourceManifestDigest);
  assert(
    sourceManifest?.schemaVersion === 1 &&
      sourceManifest.release === fromTag &&
      sourceManifest.product?.version === fromVersion,
    `Source release ${fromTag} is not a published prerelease`,
  );
  const namespace = `ghcr.io/${ports.repository.toLowerCase().split("/")[0]}`;
  for (const name of productImageNames) {
    const prefix = `${namespace}/${name}@`;
    const image = sourceManifest.images?.[name];
    assert(
      typeof image === "string" &&
        image.startsWith(prefix) &&
        digestPattern.test(image.slice(prefix.length)),
      `Unapproved ${name} image`,
    );
  }
  const sourceRevision = sourceManifest.product.sourceRevision;
  assert(
    typeof sourceRevision === "string" &&
      /^[a-f0-9]{40}$/.test(sourceRevision) &&
      sourceRelease.target === sourceRevision,
    "Source release target mismatch",
  );
  const assets = sourceRelease.assets;
  const envelope = JSON.parse(assets["candidate.json"] ?? "null");
  const candidate = envelope?.candidate;
  assert(
    candidate?.schemaVersion === 1 &&
      candidate.repository === ports.repository &&
      candidate.version === fromTag &&
      candidate.sourceRevision === sourceRevision &&
      sourceManifest.producer?.sourceRevision === sourceRevision &&
      candidateHash(candidate) === envelope.candidateHash &&
      envelope.candidateManifestDigest === sourceManifestDigest &&
      canonicalCandidate(candidate.manifest) === canonicalCandidate(sourceManifest) &&
      assets["release-manifest.json"] === `${canonicalCandidate(sourceManifest)}\n`,
    "Source release candidate or manifest mismatch",
  );
  const notes = assets["notes.md"];
  assert(
    typeof notes === "string" &&
      notes.length > 0 &&
      notes === sourceRelease.body &&
      sha256(notes) === candidate.notesSha256 &&
      candidate.notesSha256 === sourceManifest.product.notesSha256,
    "Source release notes mismatch",
  );
  validatePublishedReadiness(
    JSON.parse(assets["readiness.json"] ?? "null"),
    candidate,
    sourceManifestDigest,
  );

  const publishedSources = await ports.publishedHistory(targetTag);
  assert(
    publishedSources.some(
      (entry) => canonicalCandidate(entry) === canonicalCandidate(sourceManifest),
    ),
    "Missing published promotion source",
  );
  const history = upgradeHistory(
    publishedSources,
    targetVersion,
    sourceManifest.product.upgradeOrigins,
    sourceManifest,
  );
  const existingTarget = await ports.draft(targetTag);
  const published = existingTarget && !existingTarget.draft;
  const stagedManifest = existingTarget?.assets["release-manifest.json"];
  if (existingTarget) {
    assert(
      existingTarget.target === sourceRevision &&
        existingTarget.prerelease === false &&
        existingTarget.name === targetTag &&
        existingTarget.body === notes &&
        (stagedManifest !== undefined ||
          (!published && Object.keys(existingTarget.assets).length === 0)),
      "Existing target release conflicts with promotion source",
    );
  }
  let manifestDigest = await ports.resolveManifestDigest(targetVersion);
  assert(!published || manifestDigest, "Published promotion manifest alias missing");
  let promotedManifest;
  if (manifestDigest || stagedManifest !== undefined) {
    if (manifestDigest) assert(digestPattern.test(manifestDigest), "Invalid promotion digest");
    const frozen = manifestDigest
      ? await ports.extractManifest(manifestDigest)
      : JSON.parse(stagedManifest);
    assert(
      validInstant(frozen?.createdAt) && frozen.createdAt !== sourceManifest.createdAt,
      "Invalid promotion timestamp",
    );
    promotedManifest = makePromotion(sourceManifest, targetVersion, frozen.createdAt, history);
    assert(
      canonicalCandidate(frozen) === canonicalCandidate(promotedManifest) &&
        (stagedManifest === undefined ||
          stagedManifest === `${canonicalCandidate(promotedManifest)}\n`),
      "Existing target release manifest conflicts with promotion source",
    );
  } else {
    let createdAt = ports.now ? ports.now() : new Date().toISOString();
    if (createdAt === sourceManifest.createdAt) {
      createdAt = new Date(Date.parse(createdAt) + 1).toISOString();
    }
    promotedManifest = makePromotion(sourceManifest, targetVersion, createdAt, history);
  }

  const expectedAssets = promotedAssetsFor(
    promotedManifest,
    notes,
    await launcherFor(promotedManifest, ports),
  );
  let releaseRecord = existingTarget;
  if (!releaseRecord || releaseRecord.draft) {
    const staged = await ports.writeDraft({
      ...(releaseRecord ? { id: releaseRecord.id } : {}),
      version: targetTag,
      target: sourceRevision,
      draft: true,
      prerelease: false,
      assets: expectedAssets,
    });
    if (staged.status === "owner-action-required") return staged;
    assert(
      staged.prerelease === false &&
        canonicalCandidate(staged.assets) === canonicalCandidate(expectedAssets),
      "Promotion draft assets or prerelease flag differ from expected",
    );
    releaseRecord = staged;
  }
  if (!manifestDigest) {
    manifestDigest = await ports.packageManifest(
      promotedManifest,
      sha256(canonicalCandidate(promotedManifest)),
    );
    assert(digestPattern.test(manifestDigest), "Missing promoted manifest digest");
    assert(
      canonicalCandidate(await ports.extractManifest(manifestDigest)) ===
        canonicalCandidate(promotedManifest),
      "Promoted manifest artifact differs from expected",
    );
  }

  const aliases = productImageNames.map((name) => {
    const [image, imageDigest] = promotedManifest.images[name].split("@");
    return [`${image}:${targetVersion}`, imageDigest];
  });
  aliases.push([`${namespace}/release-manifest:${targetVersion}`, manifestDigest]);
  for (const [reference, imageDigest] of aliases) {
    if (published) await ports.requireAlias(reference, imageDigest);
    else await ports.tag(reference, imageDigest);
  }

  if (!published) {
    const staged = releaseRecord;
    const authority = await ports.mutationAuthority(sourceRevision);
    if (authority.automated) await ports.verifyTagTarget(targetTag, sourceRevision, "create");
    const final = await ports.draft(targetTag, staged.id);
    assert(
      final?.draft === true && publicationHash(final) === publicationHash(staged),
      "Promotion draft changed before publication",
    );
    await ports.verifyTagTarget(targetTag, sourceRevision, "check");
    if (!authority.automated)
      return ports.ownerHandoff({
        operation: "promote",
        target: sourceRevision,
        version: targetTag,
        id: staged.id,
        authority,
        snapshot: {
          id: final.id,
          name: final.name,
          body: final.body,
          prerelease: final.prerelease,
          target: final.target,
          assets: final.assets,
        },
        candidateManifestDigest: manifestDigest,
      });
    await ports.publish(final, { sourceRevision }, { prerelease: false, makeLatest: "true" });
    releaseRecord = { ...final, draft: false, prerelease: false };
  }

  await ports.verifyPublished(
    targetTag,
    { sourceRevision },
    { ...releaseRecord, prerelease: false, assets: expectedAssets },
  );

  const stableAdvanced = await advanceChannel(
    "stable",
    () => ports.stable(),
    (value) => ports.advanceStable(value),
    targetTag,
    manifestDigest,
  );
  const previewAdvanced = await advanceChannel(
    "preview",
    () => ports.preview(),
    (value) => ports.advancePreview(value),
    targetTag,
    manifestDigest,
  );
  return { manifestDigest, stableAdvanced, previewAdvanced };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { createReleasePorts } = await import("./product-release-io.mjs");
  const ports = createReleasePorts();
  const operation = process.argv[2];
  const inputs = {
    sourceRunId: Number(process.env.SOURCE_RUN_ID),
    from: process.env.PROMOTE_FROM,
    version: process.env.PRODUCT_VERSION,
    expectedCandidateHash: process.env.EXPECTED_CANDIDATE_HASH,
    approvalHash: process.env.EXPECTED_APPROVAL_HASH,
  };
  const result =
    operation === "prepare"
      ? await prepareProductRelease(inputs, ports)
      : operation === "inspect"
        ? await inspectPublication(inputs, ports)
        : operation === "publish"
          ? await publishProductRelease(inputs, ports)
          : operation === "promote"
            ? await promoteProductRelease(inputs, ports)
            : (() => {
                throw new Error("Choose prepare, inspect, publish or promote");
              })();
  console.log(JSON.stringify(result, null, 2));
  if (process.env.GITHUB_OUTPUT)
    for (const [key, value] of Object.entries(result)) {
      if (["string", "number", "boolean"].includes(typeof value))
        appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Exact release candidate\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n\nReview draft assets and readiness evidence before approving named-release.\n`,
    );
}
