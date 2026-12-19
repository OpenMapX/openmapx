import {
  type BigIntStats,
  constants as C,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import { componentIdSchema } from "@openmapx/extension-contracts/identifiers";
import z from "zod/v4";
import {
  currentIntegrationFingerprint,
  customDir,
  fingerprintPreparedDirectory,
  INSTALLED_DIRECTORY_MODE,
  INSTALLED_FILE_MODE,
  resolveInstallTarget,
  STAGING_DIR_NAME,
  sameDirectory,
} from "./installer-fs";
import {
  acquireIntegrationComponentLock,
  componentLockState,
  type IntegrationComponentLock,
  releaseIntegrationComponentLock,
  restoreIntegrationComponentLock,
} from "./installer-locks";
import {
  checkedWorkspace,
  type IntegrationArtifactPreparationContext,
  type IntegrationPreparationReceipt,
  inodeSchema,
  integrationPreparationReceiptSchema,
  type PreparationState,
  type PreparedIntegrationArtifact,
  preparationState,
  preparedContext,
  registerPreparationState,
  restorePreparedIntegration,
} from "./installer-preparation";

const publicationSchema = z.strictObject({
  version: z.literal(1),
  transactionId: z.uuid(),
  integrationId: componentIdSchema,
  preparation: integrationPreparationReceiptSchema,
  previousContentDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  previousIdentity: inodeSchema.nullable(),
  lockIdentity: inodeSchema,
  outcome: z.enum([
    "prepared",
    "previous-moved",
    "published",
    "commit-requested",
    "committed",
    "restore-requested",
    "restored",
  ]),
});

export type IntegrationPublicationReceipt = z.infer<typeof publicationSchema>;
export const integrationPublicationReceiptSchema = publicationSchema;

declare const publicationJournalBrand: unique symbol;
export type IntegrationPublicationJournal = Readonly<{ [publicationJournalBrand]: true }>;

const publicationJournals = new WeakMap<
  IntegrationPublicationJournal,
  {
    directory: AnchoredDirectory;
    coordination: AnchoredDirectory;
    transactionId: string;
    closed: boolean;
  }
>();

const preparationJournals = new WeakMap<PreparationState, IntegrationPublicationJournal>();

/** Server-local purpose store descriptor. No filesystem path is accepted over HTTP. */
export function createIntegrationPublicationJournal(input: {
  directory: AnchoredDirectory;
  coordination: AnchoredDirectory;
  transactionId: string;
}): IntegrationPublicationJournal {
  z.uuid().parse(input.transactionId);
  input.directory.check();
  const handle = Object.freeze({}) as IntegrationPublicationJournal;
  publicationJournals.set(handle, {
    directory: input.directory,
    coordination: input.coordination,
    transactionId: input.transactionId,
    closed: false,
  });
  return handle;
}

export function closeIntegrationPublicationJournal(handle: IntegrationPublicationJournal): void {
  const journal = publicationJournals.get(handle);
  if (!journal) throw Error("Unverified integration publication journal");
  journal.closed = true;
}

function publicationJournal(handle: IntegrationPublicationJournal) {
  const journal = publicationJournals.get(handle);
  if (!journal || journal.closed) throw Error("Integration publication journal is unavailable");
  journal.directory.check();
  return journal;
}

function readPublicationRecord(state: PreparationState): IntegrationPublicationReceipt {
  const journalHandle = preparationJournals.get(state);
  if (journalHandle) {
    const journal = publicationJournal(journalHandle);
    const receipt = publicationSchema.parse(
      JSON.parse(
        journal.directory.read(`publication-${journal.transactionId}.json`, 16384).toString("utf8"),
      ),
    );
    if (receipt.transactionId !== journal.transactionId)
      throw Error("Integration publication journal identity changed");
    return receipt;
  }
  const directory = checkedWorkspace(state);
  try {
    return publicationSchema.parse(
      JSON.parse(directory.read("publication.json", 16384).toString("utf8")),
    );
  } finally {
    directory.close();
  }
}

declare const publicationBrand: unique symbol;
export type IntegrationPublication = { readonly [publicationBrand]: true };

const publications = new WeakMap<
  IntegrationPublication,
  {
    context: IntegrationArtifactPreparationContext;
    lock: IntegrationComponentLock | null;
    receipt: IntegrationPublicationReceipt;
  }
>();

function publicationState(handle: IntegrationPublication) {
  const state = publications.get(handle);
  if (!state) throw Error("Unverified integration publication");
  return state;
}

/** Releases the component lock a live publication holds; settling one without it is refused. */
function releasePublicationLock(state: { lock: IntegrationComponentLock | null }): void {
  if (!state.lock) throw Error("Unverified integration component lock");
  releaseIntegrationComponentLock(state.lock);
  state.lock = null;
}

export function assertIntegrationPublicationJournal(
  publication: IntegrationPublication,
  journal: IntegrationPublicationJournal,
): void {
  if (preparationJournals.get(preparationState(publicationState(publication).context)) !== journal)
    throw Error("Integration publication is not owned by its authenticated purpose journal");
  publicationJournal(journal);
}

function writePublication(
  context: IntegrationArtifactPreparationContext,
  receipt: IntegrationPublicationReceipt,
  exclusive = false,
) {
  const state = preparationState(context),
    directory = checkedWorkspace(state);
  try {
    const body = JSON.stringify(publicationSchema.parse(receipt));
    const journalHandle = preparationJournals.get(state);
    if (journalHandle) {
      const journal = publicationJournal(journalHandle);
      if (journal.transactionId !== receipt.transactionId)
        throw Error("Integration publication journal transaction mismatch");
      let guard: AnchoredDirectory | undefined;
      try {
        mkdirSync(journal.coordination.name("writer"), { mode: 0o700 });
        guard = journal.coordination.directory("writer", false, true);
        const name = `publication-${receipt.transactionId}.json`;
        if (exclusive && journal.directory.listBounded(2049).length >= 2048)
          throw Error("Integration purpose journal capacity reached");
        journal.directory.write(name, body, exclusive);
      } finally {
        if (guard) {
          const identity = { dev: String(guard.stat.dev), ino: String(guard.stat.ino) };
          guard.close();
          journal.coordination.removeDirectory("writer", identity);
        }
      }
    }
    directory.write("publication.json", body);
  } finally {
    directory.close();
  }
}

function requirePublishedTarget(state: ReturnType<typeof publicationState>, signal: AbortSignal) {
  const value = currentIntegrationFingerprint(
    preparationState(state.context).rootDir,
    state.receipt.integrationId,
    signal,
  );
  if (
    !value ||
    value.contentDigest !== state.receipt.preparation.contentDigest ||
    !sameDirectory(value.identity, state.receipt.preparation.content)
  )
    throw Error("Published integration changed; preserve original transaction");
}

function loadPublication(state: ReturnType<typeof publicationState>) {
  const saved = readPublicationRecord(preparationState(state.context));
  const { outcome: _old, ...old } = state.receipt,
    { outcome: _new, ...current } = saved;
  if (JSON.stringify(old) !== JSON.stringify(current))
    throw Error("Integration publication journal changed");
  state.receipt = saved;
  return saved;
}

export async function publishPreparedIntegration(
  prepared: PreparedIntegrationArtifact,
  input: {
    transactionId: string;
    expectedPreviousContentDigest: string | null;
    expectedPreviousIdentity?: { dev: string; ino: string } | null;
    beforePublish?: (receipt: IntegrationPublicationReceipt) => void;
    journal?: IntegrationPublicationJournal;
    signal: AbortSignal;
  },
): Promise<IntegrationPublication> {
  z.uuid().parse(input.transactionId);
  const context = preparedContext(prepared);
  const state = preparationState(context);
  if (state.phase !== "prepared" || !state.receipt)
    throw Error("Integration preparation unavailable");
  await restorePreparedIntegration({
    rootDir: state.rootDir,
    receipt: state.receipt,
    signal: input.signal,
  });
  const lock = acquireIntegrationComponentLock({
    rootDir: state.rootDir,
    id: prepared.id,
    transactionId: input.transactionId,
  });
  if (input.journal) preparationJournals.set(state, input.journal);
  else preparationJournals.delete(state);
  let effectStarted = false;
  let receipt: IntegrationPublicationReceipt | undefined;
  try {
    const previous = currentIntegrationFingerprint(state.rootDir, prepared.id, input.signal);
    if ((previous?.contentDigest ?? null) !== input.expectedPreviousContentDigest)
      throw Error("Integration destination changed since inspection");
    if (
      input.expectedPreviousIdentity !== undefined &&
      (previous
        ? !input.expectedPreviousIdentity ||
          !sameDirectory(previous.identity, input.expectedPreviousIdentity)
        : input.expectedPreviousIdentity !== null)
    )
      throw Error("Integration destination identity changed since inspection");
    const lockState = componentLockState(lock);
    receipt = {
      version: 1,
      transactionId: input.transactionId,
      integrationId: prepared.id,
      preparation: state.receipt,
      previousContentDigest: previous?.contentDigest ?? null,
      previousIdentity: previous?.identity ?? null,
      lockIdentity: lockState.identity,
      outcome: "prepared",
    };
    writePublication(context, receipt, true);
    input.beforePublish?.(structuredClone(receipt));
    input.signal.throwIfAborted();
    const workspace = checkedWorkspace(state);
    try {
      const target = resolveInstallTarget(state.rootDir, prepared.id);
      state.phase = "published";
      effectStarted = true;
      if (previous) {
        renameSync(target, workspace.name("previous"));
        fsyncSync(workspace.fd);
        const root = new AnchoredDirectory(customDir(state.rootDir));
        try {
          fsyncSync(root.fd);
        } finally {
          root.close();
        }
        receipt.outcome = "previous-moved";
        writePublication(context, receipt);
      }
      renameSync(workspace.name("content"), target);
      fsyncSync(workspace.fd);
      const root = new AnchoredDirectory(customDir(state.rootDir));
      try {
        fsyncSync(root.fd);
      } finally {
        root.close();
      }
      receipt.outcome = "published";
      writePublication(context, receipt);
      const handle = Object.freeze({}) as IntegrationPublication;
      publications.set(handle, { context, lock, receipt });
      requirePublishedTarget(publicationState(handle), new AbortController().signal);
      return handle;
    } finally {
      workspace.close();
    }
  } catch (error) {
    if (!effectStarted) {
      if (receipt) {
        const previous = currentIntegrationFingerprint(
          state.rootDir,
          prepared.id,
          new AbortController().signal,
        );
        if (
          (previous?.contentDigest ?? null) !== receipt.previousContentDigest ||
          (previous &&
            (!receipt.previousIdentity ||
              !sameDirectory(previous.identity, receipt.previousIdentity)))
        )
          throw Error("Integration pre-publication failure requires reconciliation", {
            cause: error,
          });
        receipt.outcome = "restored";
        writePublication(context, receipt);
        state.phase = "published";
      }
      releaseIntegrationComponentLock(lock);
    }
    throw error;
  }
}

export function describeIntegrationPublication(
  handle: IntegrationPublication,
): IntegrationPublicationReceipt {
  return structuredClone(loadPublication(publicationState(handle)));
}

/** Read only the fixed journal belonging to an already retained preparation. */
export function inspectIntegrationPublication(options: {
  rootDir: string;
  preparation: IntegrationPreparationReceipt;
  transactionId: string;
  journal?: IntegrationPublicationJournal;
}): IntegrationPublicationReceipt {
  const preparation = integrationPreparationReceiptSchema.parse(options.preparation);
  const state: PreparationState = {
    rootDir: resolve(options.rootDir),
    preparationId: preparation.preparationId,
    workspace: preparation.workspace,
    phase: "published",
    receipt: preparation,
  };
  if (options.journal) preparationJournals.set(state, options.journal);
  const directory = checkedWorkspace(state);
  try {
    const receipt = readPublicationRecord(state);
    if (
      receipt.transactionId !== options.transactionId ||
      JSON.stringify(receipt.preparation) !== JSON.stringify(preparation)
    )
      throw Error("Integration publication does not belong to its original preparation");
    return receipt;
  } finally {
    directory.close();
  }
}

export async function restoreIntegrationPublication(options: {
  rootDir: string;
  receipt: IntegrationPublicationReceipt;
  signal: AbortSignal;
  journal?: IntegrationPublicationJournal;
}): Promise<IntegrationPublication> {
  const receipt = publicationSchema.parse(options.receipt);
  const state: PreparationState = {
    rootDir: resolve(options.rootDir),
    preparationId: receipt.preparation.preparationId,
    workspace: receipt.preparation.workspace,
    phase: "published",
    receipt: receipt.preparation,
  };
  if (options.journal) preparationJournals.set(state, options.journal);
  const context = registerPreparationState(state);
  const handle = Object.freeze({}) as IntegrationPublication;
  publications.set(handle, { context, lock: null, receipt });
  const actual = loadPublication(publicationState(handle));
  const terminal = actual.outcome === "committed" || actual.outcome === "restored";
  const lockState = {
    rootDir: options.rootDir,
    id: receipt.integrationId,
    transactionId: receipt.transactionId,
    identity: receipt.lockIdentity,
  };
  if (!terminal) publicationState(handle).lock = restoreIntegrationComponentLock(lockState);
  else {
    const path = join(customDir(options.rootDir), ".installation-locks", receipt.integrationId);
    let identity: BigIntStats | null = null;
    try {
      identity = lstatSync(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (
      identity &&
      sameDirectory({ dev: String(identity.dev), ino: String(identity.ino) }, receipt.lockIdentity)
    ) {
      const root = new AnchoredDirectory(customDir(options.rootDir));
      let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
      try {
        locks = root.directory(".installation-locks", false, true);
        directory = locks.directory(receipt.integrationId, false, true);
        if (
          !sameDirectory(
            { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
            receipt.lockIdentity,
          )
        )
          throw Error("Original integration lock changed");
        if (directory.listBounded(2).length === 0) {
          directory.close();
          locks.removeDirectory(receipt.integrationId, receipt.lockIdentity);
        } else {
          // Directory inode numbers can be reused after the original lock is
          // removed. A completed receipt observes its result; it must never
          // adopt or release a later transaction's lock on that inode.
          const owner = z
            .strictObject({ version: z.literal(1), transactionId: z.uuid() })
            .parse(JSON.parse(directory.read("owner.json", 2048).toString("utf8")));
          if (owner.transactionId === receipt.transactionId)
            publicationState(handle).lock = restoreIntegrationComponentLock(lockState);
        }
      } finally {
        directory?.close();
        locks?.close();
        root.close();
      }
    }
  }
  if (["published", "commit-requested"].includes(actual.outcome))
    requirePublishedTarget(publicationState(handle), options.signal);
  return handle;
}

export async function settleIntegrationPublication(
  handle: IntegrationPublication,
  decision: "commit" | "restore",
  signal: AbortSignal,
): Promise<{ outcome: "committed" | "restored"; contentDigest: string | null }> {
  const state = publicationState(handle),
    receipt = loadPublication(state),
    preparation = preparationState(state.context);
  const terminal = receipt.outcome === "committed" || receipt.outcome === "restored";
  if (terminal && (decision === "commit") !== (receipt.outcome === "committed"))
    throw Error("Integration transaction already settled with a different decision");
  if (!terminal && !state.lock)
    throw Error("Integration transaction has no original component lock");
  const workspace = checkedWorkspace(preparation);
  let guard: AnchoredDirectory | undefined;
  try {
    try {
      mkdirSync(workspace.name("settlement-writer"), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw Error("Integration settlement is busy");
      throw error;
    }
    guard = workspace.directory("settlement-writer");
    const target = resolveInstallTarget(preparation.rootDir, receipt.integrationId);
    const removeOwned = (
      name: string,
      expected: { dev: string; ino: string },
      expectedDigest: string | null,
      verifyDigest: boolean,
    ) => {
      let current: BigIntStats;
      try {
        current = lstatSync(workspace.name(name), { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (
        !current.isDirectory() ||
        String(current.dev) !== expected.dev ||
        String(current.ino) !== expected.ino
      )
        throw Error("Integration transaction directory changed");
      if (
        verifyDigest &&
        fingerprintPreparedDirectory(workspace.name(name), signal, false).contentDigest !==
          expectedDigest
      )
        throw Error("Integration transaction bytes changed");
      rmSync(workspace.name(name), { recursive: true, force: false });
      fsyncSync(workspace.fd);
    };
    if (terminal) {
      if (receipt.outcome === "restored") {
        removeOwned(
          "rejected",
          receipt.preparation.content,
          receipt.preparation.contentDigest,
          false,
        );
        removeOwned(
          "content",
          receipt.preparation.content,
          receipt.preparation.contentDigest,
          false,
        );
      }
      if (state.lock) releasePublicationLock(state);
      return {
        outcome: receipt.outcome as "committed" | "restored",
        contentDigest:
          receipt.outcome === "committed"
            ? receipt.preparation.contentDigest
            : receipt.previousContentDigest,
      };
    }
    if (decision === "commit") {
      if (receipt.outcome === "restore-requested")
        throw Error("Integration transaction was restored");
      requirePublishedTarget(state, signal);
      const wasRequested = receipt.outcome === "commit-requested";
      receipt.outcome = "commit-requested";
      writePublication(state.context, receipt);
      if (receipt.previousIdentity)
        removeOwned(
          "previous",
          receipt.previousIdentity,
          receipt.previousContentDigest,
          !wasRequested,
        );
      receipt.outcome = "committed";
      writePublication(state.context, receipt);
      releasePublicationLock(state);
      return { outcome: "committed", contentDigest: receipt.preparation.contentDigest };
    }
    if (receipt.outcome === "commit-requested")
      throw Error("Integration transaction was committed");
    {
      if (receipt.outcome !== "restore-requested") {
        if (receipt.outcome === "prepared" || receipt.outcome === "previous-moved") {
          const current = currentIntegrationFingerprint(
            preparation.rootDir,
            receipt.integrationId,
            signal,
          );
          const newTarget =
            current &&
            sameDirectory(current.identity, receipt.preparation.content) &&
            current.contentDigest === receipt.preparation.contentDigest;
          if (!newTarget) {
            if (
              current &&
              (!receipt.previousIdentity ||
                !sameDirectory(current.identity, receipt.previousIdentity) ||
                current.contentDigest !== receipt.previousContentDigest)
            )
              throw Error("Integration destination changed before restoration");
            const original = workspace.directory("content", false, true);
            try {
              if (
                !sameDirectory(
                  { dev: String(original.stat.dev), ino: String(original.stat.ino) },
                  receipt.preparation.content,
                ) ||
                fingerprintPreparedDirectory(workspace.name("content"), signal).contentDigest !==
                  receipt.preparation.contentDigest
              )
                throw Error("Prepared integration changed before restoration");
            } finally {
              original.close();
            }
          }
        } else requirePublishedTarget(state, signal);
        receipt.outcome = "restore-requested";
        writePublication(state.context, receipt);
      }
      const current = currentIntegrationFingerprint(
        preparation.rootDir,
        receipt.integrationId,
        signal,
      );
      if (
        current &&
        sameDirectory(current.identity, receipt.preparation.content) &&
        current.contentDigest === receipt.preparation.contentDigest
      ) {
        renameSync(target, workspace.name("rejected"));
        fsyncSync(workspace.fd);
      } else if (
        current &&
        (!receipt.previousIdentity ||
          !sameDirectory(current.identity, receipt.previousIdentity) ||
          current.contentDigest !== receipt.previousContentDigest)
      )
        throw Error("Integration destination changed during restore");
      const after = currentIntegrationFingerprint(
        preparation.rootDir,
        receipt.integrationId,
        signal,
      );
      if (!after && receipt.previousIdentity) {
        const previous = workspace.directory("previous", false, false);
        try {
          if (
            String(previous.stat.dev) !== receipt.previousIdentity.dev ||
            String(previous.stat.ino) !== receipt.previousIdentity.ino ||
            fingerprintPreparedDirectory(workspace.name("previous"), signal, false)
              .contentDigest !== receipt.previousContentDigest
          )
            throw Error("Original integration backup changed");
        } finally {
          previous.close();
        }
        renameSync(workspace.name("previous"), target);
        fsyncSync(workspace.fd);
      }
      const restored = currentIntegrationFingerprint(
        preparation.rootDir,
        receipt.integrationId,
        signal,
      );
      if (
        (restored?.contentDigest ?? null) !== receipt.previousContentDigest ||
        (restored &&
          receipt.previousIdentity &&
          !sameDirectory(restored.identity, receipt.previousIdentity))
      )
        throw Error("Integration restoration is not proven");
      const root = new AnchoredDirectory(customDir(preparation.rootDir));
      try {
        fsyncSync(root.fd);
      } finally {
        root.close();
      }
      receipt.outcome = "restored";
      writePublication(state.context, receipt);
    }
    removeOwned("rejected", receipt.preparation.content, receipt.preparation.contentDigest, false);
    removeOwned("content", receipt.preparation.content, receipt.preparation.contentDigest, false);
    releasePublicationLock(state);
    return { outcome: "restored", contentDigest: receipt.previousContentDigest };
  } finally {
    if (guard) {
      const identity = { dev: String(guard.stat.dev), ino: String(guard.stat.ino) };
      guard.close();
      workspace.removeDirectory("settlement-writer", identity);
    }
    workspace.close();
  }
}

/** Only direct CLI installs expose the readable installed modes.
 * Retained API publications keep their private preparation modes. */
export function normalizeCompletedCliInstallation(handle: IntegrationPublication): void {
  const publication = publicationState(handle),
    state = preparationState(publication.context);
  const receipt = loadPublication(publication);
  if (preparationJournals.has(state) || receipt.outcome !== "committed")
    throw Error("Committed local CLI publication required");
  requirePublishedTarget(publication, new AbortController().signal);
  const directory = new AnchoredDirectory(
    resolveInstallTarget(state.rootDir, receipt.integrationId),
  );
  let count = 0;
  const walk = (parent: AnchoredDirectory) => {
    parent.check();
    fchmodSync(parent.fd, INSTALLED_DIRECTORY_MODE);
    for (const name of parent.listBounded(4096)) {
      if (++count > 4096) throw Error("Installed integration entry limit exceeded");
      const path = parent.name(name),
        before = lstatSync(path, { bigint: true });
      if (before.isDirectory()) {
        const child = parent.directory(name);
        try {
          walk(child);
        } finally {
          child.close();
        }
      } else {
        const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
        try {
          const opened = fstatSync(fd, { bigint: true });
          if (
            !opened.isFile() ||
            opened.nlink !== 1n ||
            opened.uid !== BigInt(process.getuid?.() ?? -1) ||
            opened.dev !== before.dev ||
            opened.ino !== before.ino ||
            (opened.mode & 0o022n) !== 0n
          )
            throw Error("Installed integration file changed");
          fchmodSync(fd, INSTALLED_FILE_MODE);
          const actual = parent.fileIdentity(name, false);
          if (actual.dev !== String(opened.dev) || actual.ino !== String(opened.ino))
            throw Error("Installed integration file replaced");
        } finally {
          closeSync(fd);
        }
      }
    }
    parent.check();
  };
  try {
    if (
      !sameDirectory(
        { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
        receipt.preparation.content,
      )
    )
      throw Error("Installed CLI directory changed");
    walk(directory);
    requirePublishedTarget(publication, new AbortController().signal);
  } finally {
    directory.close();
  }
}

export function retireCompletedCliPreparation(
  context: IntegrationArtifactPreparationContext,
): void {
  const state = preparationState(context);
  if (
    preparationJournals.has(state) ||
    state.phase !== "published" ||
    readPublicationRecord(state).outcome !== "committed"
  )
    throw Error("Committed local CLI preparation required");
  const workspace = checkedWorkspace(state);
  const root = new AnchoredDirectory(customDir(state.rootDir));
  let parent: AnchoredDirectory | undefined;
  try {
    if (JSON.stringify(workspace.listBounded(2)) !== '["publication.json"]')
      throw Error("Unexpected committed CLI preparation contents");
    workspace.removeFile("publication.json");
    parent = root.directory(STAGING_DIR_NAME);
    parent.removeDirectory(`preparation-${state.preparationId}`, state.workspace);
    state.phase = "discarded";
  } finally {
    parent?.close();
    root.close();
    workspace.close();
  }
}
