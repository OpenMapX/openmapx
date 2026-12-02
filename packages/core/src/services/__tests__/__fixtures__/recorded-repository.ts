import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type GrantId, normalizeGrants } from "@openmapx/extension-contracts/grants";
import { agentStatePaths } from "../../agent-state";
import {
  COMMUNITY_RECORD_VERSION,
  type CommunityRepositoryRecord,
  communityRecordFileName,
  manifestSha256,
} from "../../community-repository-records";

/**
 * A community repository as the operations agent installs it under
 * `<rootDir>/infra/docker`: a checkout holding each manifest, and a record
 * owned by the test's uid that lists their digests and approved grants.
 */
export function writeRecordedRepository(
  rootDir: string,
  input: {
    extensionId: string;
    services: Array<{ id: string; manifest: Record<string, unknown>; path?: string }>;
    approvedGrants?: Record<string, string[]>;
  },
): { repository: string; checkout: string } {
  const url = `https://example.test/${input.extensionId}.git`;
  const repository = createHash("sha256").update(url).digest("hex").slice(0, 16);
  const community = agentStatePaths(join(rootDir, "infra", "docker")).community;
  const checkout = join(community, repository);
  const manifests = input.services.map(({ id, manifest, path = id }) => {
    const directory = path === "" ? checkout : join(checkout, path);
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    const bytes = Buffer.from(JSON.stringify(manifest));
    writeFileSync(join(directory, "service.json"), bytes, { mode: 0o644 });
    return { path, sha256: manifestSha256(bytes) };
  });
  // The reader refuses a list that is not distinct and sorted, which would
  // make the whole record unreadable.
  const approvedGrants = Object.fromEntries(
    Object.entries(input.approvedGrants ?? {}).map(([id, grants]) => [
      id,
      normalizeGrants(grants as GrantId[]),
    ]),
  );
  const record: CommunityRepositoryRecord = {
    version: COMMUNITY_RECORD_VERSION,
    repository,
    url,
    commit: "1".repeat(40),
    extensionId: input.extensionId,
    manifests: manifests.sort((left, right) => left.path.localeCompare(right.path)),
    approvedGrants,
    pending: null,
  };
  writeFileSync(join(community, communityRecordFileName(repository)), JSON.stringify(record), {
    mode: 0o644,
  });
  return { repository, checkout };
}
