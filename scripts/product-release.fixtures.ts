const revision = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
export function fixture() {
  const names = ["api", "web", "data-manager", "ops-agent", "transitous-runner"];
  const configuration = {
    schemaVersion: 1,
    version: "0.1.0-alpha.1",
    notesPath: "docs/docs/releases/0.1.0-alpha.1.md",
    compatibility: {
      extensionProtocol: "1.0",
      webExtensionProtocol: "1.0",
      platforms: ["linux/amd64"],
    },
    upgradeOrigins: [] as string[],
    limitations: ["Experimental, no stable support"],
    impacts: [] as string[],
  };
  const producer = {
    repository: "OpenMapX/openmapx",
    workflowPath: ".github/workflows/ci.yml",
    sourceRevision: revision,
    runId: 123,
    runAttempt: 2,
    event: "push",
  };
  const producerManifest: {
    schemaVersion: number;
    release: string;
    producer: typeof producer;
    images: Record<string, string>;
    buildMetadata: {
      version: number;
      images: Record<
        string,
        {
          sourceRevision: string;
          inputHash: string;
          builtAt: string;
          coldRefreshedAt: string;
        }
      >;
    };
    databaseMigrationHead: { tag: string; when: number };
    stateEpoch: number;
    sourceSequence: number;
    createdAt: string;
    upgradeFloor?: Record<string, unknown>;
  } = {
    schemaVersion: 1,
    release: `${revision}-123-2`,
    producer,
    images: Object.fromEntries(names.map((name) => [name, `ghcr.io/openmapx/${name}@${digest}`])),
    buildMetadata: {
      version: 1,
      images: Object.fromEntries(
        names.map((name) => [
          name,
          {
            sourceRevision: revision,
            inputHash: "d".repeat(64),
            builtAt: "2026-10-18T10:00:00.000Z",
            coldRefreshedAt: "2026-10-18T10:00:00.000Z",
          },
        ]),
      ),
    },
    databaseMigrationHead: { tag: "0001_database_objects", when: 1794754360788 },
    stateEpoch: 1,
    sourceSequence: 4211,
    createdAt: "2026-10-18T10:00:00.000Z",
  };
  const jobs = [
    "lint / types / test",
    "Publish coherent release",
    ...names.map((name) => `Build or reuse and scan ${name}`),
  ].map((name) => ({ name, status: "completed", conclusion: "success" }));
  const run = {
    id: 123,
    run_attempt: 2,
    path: ".github/workflows/ci.yml",
    head_sha: revision,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    repository: { full_name: "OpenMapX/openmapx" },
  };
  return {
    configuration,
    notes: "# Intended alpha\n\nExperimental candidate; no release published.\n",
    run,
    jobs,
    producerManifest,
    producerManifestDigest: digest,
    repository: "OpenMapX/openmapx",
  };
}
