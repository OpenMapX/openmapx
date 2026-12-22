import { createHash } from "node:crypto";
import { assert, productVersionPattern, stableVersionPattern } from "./product-release-config.mjs";
export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stable(value[key])]),
    );
  return value;
}
export const canonicalCandidate = (payload) => JSON.stringify(stable(payload));
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const candidateHash = (payload) => sha256(canonicalCandidate(payload));
export function compareProductVersions(a, b) {
  const parse = (value) => {
    const stripped = value.replace(/^v/, "");
    const prerelease = productVersionPattern.exec(stripped);
    if (prerelease) {
      return [
        ...prerelease.slice(1, 4).map(BigInt),
        BigInt({ alpha: 0, beta: 1, rc: 2 }[prerelease[4]]),
        BigInt(prerelease[5]),
      ];
    }
    const release = stableVersionPattern.exec(stripped);
    assert(release, "Invalid product version");
    return [...release.slice(1, 4).map(BigInt), 3n, 0n];
  };
  const left = parse(a),
    right = parse(b);
  for (let i = 0; i < left.length; i++)
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}

// Keep the installed reader's original field order. The workflow never installs workspace packages.
export function manifestSha256(manifest) {
  const {
    schemaVersion,
    release,
    images,
    producer,
    buildMetadata,
    product,
    databaseMigrationHead,
    stateEpoch,
    ...later
  } = manifest;
  const { api, web, "data-manager": data, cli, "transitous-runner": runner } = images;
  const { tag, when } = databaseMigrationHead;
  return sha256(
    JSON.stringify({
      schemaVersion,
      release,
      images: { api, web, "data-manager": data, cli, "transitous-runner": runner },
      producer: stable(producer),
      buildMetadata: stable(buildMetadata),
      product: stable(product),
      databaseMigrationHead: { tag, when },
      stateEpoch,
      ...stable(later),
    }),
  );
}

function checkEdges(version, origins, destination, past) {
  const lastBeta = [...past.keys()].findLast((id) => id.includes("-beta."));
  assert(
    Array.isArray(origins) && new Set(origins).size === origins.length,
    "Duplicate or missing upgrade origins",
  );
  if (version === "2027.1.0-beta.1")
    assert(!origins.length && !past.size, "First beta requires a fresh installation");
  if (version.includes("-beta.") && lastBeta)
    assert(origins.includes(lastBeta), "Missing previous published beta");
  for (const id of origins) {
    const source = past.get(id);
    assert(
      source &&
        source.stateEpoch === destination.stateEpoch &&
        source.sourceSequence >= (destination.upgradeFloor?.sourceSequence ?? 0) &&
        source.sourceSequence <= destination.sourceSequence &&
        source.databaseMigrationHead.when <= destination.databaseMigrationHead.when,
      "Unpublished or incompatible upgrade origin",
    );
  }
}

export function promotedManifest(source, version, createdAt, upgradeHistory) {
  return {
    ...source,
    release: `v${version}`,
    createdAt,
    product: {
      ...source.product,
      version,
      upgradeHistory,
      promotedFrom: { version: source.product.version, manifestSha256: manifestSha256(source) },
    },
  };
}

export function upgradeHistory(published, version, origins, destination) {
  assert(Array.isArray(published), "Missing publication history");
  const history = [];
  const past = new Map();
  let previous;
  for (const manifest of published) {
    const product = manifest.product;
    const id = product?.version;
    assert(
      typeof id === "string" &&
        (productVersionPattern.test(id) || stableVersionPattern.test(id)) &&
        manifest.schemaVersion === 1 &&
        manifest.release === `v${id}` &&
        compareProductVersions(id, version) < 0 &&
        (!previous || compareProductVersions(previous, id) < 0) &&
        canonicalCandidate(product.upgradeHistory) === canonicalCandidate(history),
      "Inconsistent published upgrade history",
    );
    checkEdges(id, product.upgradeOrigins, manifest, past);
    const incoming = [...product.upgradeOrigins];
    if (stableVersionPattern.test(id)) {
      const from = product.promotedFrom?.version;
      const source = past.get(from);
      assert(
        source &&
          from.split("-")[0] === id &&
          canonicalCandidate(promotedManifest(source, id, manifest.createdAt, history)) ===
            canonicalCandidate(manifest),
        "Invalid published promotion",
      );
      incoming.push(from);
    } else assert(!product.promotedFrom, "Unexpected prerelease promotion");
    history.push({
      version: id,
      manifestSha256: manifestSha256(manifest),
      upgradeOrigins: incoming,
    });
    past.set(id, manifest);
    previous = id;
  }
  if (stableVersionPattern.test(version) && previous) {
    // A promotion reuses the prerelease images. It must still carry the newest
    // published schema, even when it declares no incoming upgrade paths.
    const latest = past.get(previous);
    assert(
      destination.product?.migrationCount === latest.product.migrationCount &&
        destination.product?.migrationLockSha256 === latest.product.migrationLockSha256 &&
        destination.databaseMigrationHead.when === latest.databaseMigrationHead.when &&
        destination.databaseMigrationHead.tag === latest.databaseMigrationHead.tag,
      "Promotion would roll back the published migration prefix",
    );
  }
  checkEdges(version, origins, destination, past);
  return history;
}
