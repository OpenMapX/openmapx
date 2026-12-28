/** Checkout-only entry point for the Linux crash driver. */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { prepareExtensionBackup } from "../../src/commands/backup";

import { loadedRegistry } from "../../src/lib/extension-runtime";
import { withHostTargets } from "../../src/lib/host-effect";
import { IntegrationStore } from "../../src/lib/integration-store";
import { repoPaths } from "../../src/lib/paths";

const id = "test-interruption";
async function exercise() {
  const { root, infraDir } = repoPaths();
  const child = "test-interruption-client";
  if (process.argv[2] === "verify") {
    const stable = services.readExtensionRecord(infraDir, id);
    if (!stable || stable.pending || stable.next.manifest.version !== "1.0.0")
      throw Error("Pending backup was not undone");
    if (
      services.readIntegrationRecords(infraDir).records.has(child) ||
      fs.existsSync(join(services.hostStatePaths(infraDir).customIntegrations, child))
    )
      throw Error("Integration checkout survived undo");
    console.log("Restored 1.0.0");
    return;
  }
  async function artifactFor(child: string) {
    const source = join(infraDir, child);
    const outFile = join(infraDir, `${child}.tar.gz`);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(
      join(source, "manifest.json"),
      JSON.stringify({
        id: child,
        name: child,
        version: "1.0.0",
        domains: ["map-overlay"],
        quality: "community",
        platform: "1.0",
      }),
    );
    await packageIntegration({ rootDir: root, source, outFile });
    const artifact = "https://example.test/client.tar.gz";
    const sha256 = services.sha256Hex(fs.readFileSync(outFile));
    const store = new IntegrationStore({
      rootDir: root,
      uid: process.geteuid?.() ?? 0,
      builtInIds: () => new Set(),
      download: async ({ destination }) => fs.copyFileSync(outFile, destination),
    });
    return { store, artifact, sha256 };
  }
  const previous: services.ExtensionDecision = {
    manifest: {
      id,
      name: id,
      platform: "1.0",
      version: "1.0.0",
    },
    transactionId: `txn1_${"1".repeat(24)}`,
    state: "enabled",
    sourceTrust: "community",
    sourceUrl: "https://example.test/extension.json",
    approvedGrants: {},
    settingsRef: null,
    integrations: {},
    repositories: {},
  };
  const disable = process.argv[2] === "disable" || process.argv[2] === "consumer";
  if (!disable) {
    const original = "test-original-client";
    const stable = services.readExtensionRecord(infraDir, id);
    if (stable) Object.assign(previous, stable.next);
    else {
      const { store, artifact, sha256 } = await artifactFor(original);
      const transactionId = `itx1_${"4".repeat(24)}`;
      await store.publish(
        {
          extensionId: id,
          integrationId: original,
          source: { kind: "artifact", url: artifact, sha256 },
        },
        AbortSignal.timeout(30000),
        transactionId,
      );
      await store.settle({ integrationId: original, transactionId, outcome: "commit" });
      const files = services.readIntegrationRecords(infraDir).records.get(original)?.files;
      if (!files) throw Error("Missing original child");
      previous.integrations[original] = {
        transactionId,
        digest: services.sha256Hex(Buffer.from(services.fingerprintJson(files))),
      };
      previous.manifest.integrations = [{ id: original, artifact, sha256 }];
    }
  } else
    previous.manifest.services = [
      { repo: "https://example.test/one.git", service: "test-provider" },
    ];
  services.writeExtensionRecord(infraDir, {
    id,
    version: 1,
    next: previous,
    pending: null,
    previous: null,
  });
  const transactionId = `txn1_${"2".repeat(24)}`;
  const registry = await loadedRegistry();
  const publish = disable || process.argv[2] === "publish";
  const record: services.ExtensionRecord = {
    id,
    version: 1,
    previous,
    next: {
      ...previous,
      integrations: { ...previous.integrations },
      transactionId,
      manifest: { ...previous.manifest, version: "2.0.0" },
    },
    pending: {
      transactionId,
      phase: "prepared",
      action: "update",
      selectionBefore: services.readDesiredSelection(infraDir),
      runningBefore: [],
      addedRoots: [],
      resourcesBefore: { volumes: [], networks: [], roles: [], schemas: [] },
    },
  };
  const killAt = publish
    ? join(services.hostStatePaths(infraDir).customIntegrations, child)
    : join(services.hostStatePaths(infraDir).extensions, `${id}.json`);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (!disable && to === killAt) process.kill(process.pid, "SIGKILL");
  };
  syncBuiltinESMExports();
  fs.mkdirSync(join(infraDir, "backups"), { recursive: true });
  await services.withBackupStoreLock(infraDir, () =>
    withHostTargets(
      { kind: "extension.update", targets: registry.list().map((s) => s.manifest.id) },
      async () => {
        if (!publish) {
          // Use an already running fixture container with a backed-up volume
          // as the extension's backup target. Only this registry sees the owner.
          const target = registry.get("traefik");
          if (!target) throw Error("Missing backup target");
          target.extension = { id, approvedGrants: [] };
          return prepareExtensionBackup(record, registry, []);
        }
        // The parent pins the child transaction before the store renames its tree.
        const { store, artifact, sha256 } = await artifactFor(child);
        const childId = `itx1_${"3".repeat(24)}`;
        if (disable) {
          delete record.next.manifest.services;
          record.next.sourceUrl = "https://example.test/extension.json";
          record.previous = null;
          const revision = services.currentConfigurationGeneration(infraDir);
          if (!record.pending || !revision) throw Error("Missing generation");
          record.pending.action = "disable";
          record.next.state = "disabled";
          record.pending.revisionBefore = revision;
          if (process.argv[2] === "consumer") record.pending.consumers = ["data-manager"];
        }
        record.next.manifest.integrations = [
          ...(previous.manifest.integrations ?? []),
          { id: child, artifact, sha256 },
        ];
        record.next.integrations[child] = { transactionId: childId, digest: "0".repeat(64) };
        services.writeExtensionRecord(infraDir, record);
        await store.publish(
          {
            extensionId: id,
            integrationId: child,
            source: { kind: "artifact", url: artifact, sha256 },
          },
          AbortSignal.timeout(30000),
          childId,
        );
        if (disable && record.pending) {
          await store.settle({ integrationId: child, transactionId: childId, outcome: "commit" });
          const files = services.readIntegrationRecords(infraDir).records.get(child)?.files;
          if (!files) throw Error("No installed integration");
          record.next.integrations[child] = {
            transactionId: childId,
            digest: services.sha256Hex(Buffer.from(services.fingerprintJson(files))),
          };
          record.previous = {
            ...record.next,
            state: "enabled",
            transactionId: previous.transactionId,
          };
          record.pending.phase = "published";
          services.writeExtensionRecord(infraDir, record);
        }
      },
    ),
  );
}
void exercise();
