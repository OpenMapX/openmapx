/** Two processes share one production store. Stop the owner inside the real
 * critical section, then prove that only descriptor closure admits cleanup. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { ArtifactTransferStore, control, ops } = await import(pathToFileURL(process.argv[2]));
const ownerId = "native-admin";
const purpose = "prepared-artifact";
const request = () => ({
  ownerId,
  purpose,
  direction: "upload",
  declaredBytes: 2,
  operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
});

function stopOwner() {
  writeSync(1, "held\n");
  process.kill(process.pid, "SIGSTOP");
  throw Error("Stopped owner unexpectedly resumed");
}

async function hold(options, stageId) {
  if (!stageId) {
    // The capacity check runs inside the metadata writer before admission.
    await new ArtifactTransferStore({ ...options, capacity: stopOwner }).createStage(request());
    return;
  }
  await new ArtifactTransferStore(options).openDownload(
    { stageId, ownerId, purpose, attemptId: randomUUID(), deadlineAt: Date.now() + 60000 },
    async ({ body }) => {
      const first = await body.getReader().read();
      assert.deepEqual([...first.value], [7, 8]);
      stopOwner();
    },
  );
}

async function exportStage(store, root) {
  const operation = {
    kind: "artifactTransfer.export",
    ownerId,
    serviceId: "osrm",
    expectedArtifactFingerprint: "a".repeat(64),
  };
  const operationFingerprint = ops.opsOperationFingerprint(operation);
  const admittedAt = Date.now();
  const requestedDeadlineAt = admittedAt + 600000;
  const operationKey = ops.createControlRootOperationKey({
    notAfter: requestedDeadlineAt,
    nonce: randomBytes(16),
  });
  const admission = ops.normalizeExecutionAdmission({
    operationFingerprint,
    operationKey,
    kind: operation.kind,
    admittedAt,
    requestedDeadlineAt,
  });
  const execution = {
    executor: "ops-agent",
    principal: "api",
    executionId: `job1_${randomUUID().replaceAll("-", "")}`,
    operationKey,
    operationFingerprint,
    deadlineAt: admission.deadlineAt,
    fingerprint: admission.fingerprint,
  };
  const serviceIds = ["osrm"];
  const infraDir = join(root, "infra");
  mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
  await control.provisionControlDirectories(infraDir);
  const installation = control.openControlInstallation({ infraDir, role: "ops-agent", serviceIds });
  try {
    const controlAuthority = await control.retainAdmittedControlExecution(installation, {
      execution,
      operation,
      kind: operation.kind,
      admittedAt,
      requestedDeadlineAt,
      serviceIds,
    });
    const ownedTargetLease = await control.acquireArtifactTargetLease({
      owner: controlAuthority,
      serviceIds,
    });
    try {
      await control.beginControlEffect(controlAuthority);
      return await store.writePreparedExport(
        {
          execution,
          claim: { operation },
          controlAuthority,
          ownedTargetLease,
          signal: new AbortController().signal,
        },
        async (target) => {
          target.end(Buffer.from([7, 8]));
          return { artifactFingerprint: operation.expectedArtifactFingerprint };
        },
      );
    } finally {
      control.closeArtifactTargetLeaseHandle(ownedTargetLease);
    }
  } finally {
    control.closeControlInstallation(installation);
  }
}

async function check(mode) {
  const root = mkdtempSync(join(tmpdir(), "omx-native-ownership-"));
  const options = { dataRoot: join(root, "stages"), privateRoot: join(root, "private") };
  let now = Date.now();
  const store = new ArtifactTransferStore({
    ...options,
    now: () => now,
    capacity: () => ({ bytes: 4 * 1024 ** 3, inodes: 10000 }),
  });
  try {
    const download = mode === "writer" ? null : await exportStage(store, root);
    const child = spawn(
      process.execPath,
      [
        import.meta.filename,
        process.argv[2],
        "hold",
        JSON.stringify(options),
        download?.stageId ?? "",
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(child, "exit");
    const sweep = () => store.reconcileTransferStages({ signal: new AbortController().signal });
    try {
      const [message] = await Promise.race([
        once(child.stdout, "data", { signal: AbortSignal.timeout(20000) }),
        exited,
      ]);
      assert.equal(String(message), "held\n");
      if (!download) {
        await assert.rejects(store.createStage(request()), { statusCode: 503 });
      } else {
        const { stageId } = download;
        if (mode === "delete") {
          await store.drainByteStreams();
          await assert.rejects(store.deleteStage({ stageId, ownerId: "other" }), {
            statusCode: 404,
          });
          await assert.rejects(store.deleteStage({ stageId, ownerId }), { statusCode: 409 });
        } else {
          now = Date.parse(download.expiresAt) + 1;
          assert.deepEqual(await sweep(), { expired: 0, removed: 0, cleanupFailed: 0 });
        }
        assert.equal(await store.reservedBytes(), 2);
        assert.equal((await store.getStage({ stageId, ownerId, purpose })).state, "ready");
        assert.deepEqual([...readFileSync(join(options.dataRoot, stageId, "content"))], [7, 8]);
      }
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    assert.equal((await exited)[1], "SIGKILL");
    if (mode === "expiry") {
      assert.deepEqual(await sweep(), { expired: 1, removed: 1, cleanupFailed: 0 });
    } else {
      const { stageId } = download ?? (await store.createStage(request()));
      await store.deleteStage({ stageId, ownerId });
    }
    assert.equal(await store.reservedBytes(), 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// Uploading many small chunks must not need a metadata lock per chunk.
// Count actual durable progress updates while making capacity tight enough
// that counting already-written bytes twice would refuse the stream.
async function checkProgress() {
  const root = mkdtempSync(join(tmpdir(), "omx-native-progress-"));
  const dataRoot = join(root, "data"),
    privateRoot = join(root, "private");
  const now = Date.now(),
    chunk = 65536,
    total = 128 * chunk;
  let content,
    headroom = 1024 ** 3;
  const store = new ArtifactTransferStore({
    dataRoot,
    privateRoot,
    now: () => now,
    capacity: () => ({
      bytes: headroom + total - (content ? statSync(content).size : 0),
      inodes: 10000,
    }),
  });
  try {
    mkdirSync(join(privateRoot, "writer"), { mode: 0o700 });
    await assert.rejects(store.createStage(request()), { statusCode: 503 });
    rmSync(join(privateRoot, "writer"), { recursive: true });
    const { stageId } = await store.createStage({ ...request(), declaredBytes: total });
    content = join(dataRoot, stageId, "content");
    let sent = 0;
    const checkpoints = new Set();
    const result = await store.upload({
      stageId,
      ownerId,
      purpose,
      attemptId: randomUUID(),
      deadlineAt: now + 60000,
      body: new ReadableStream(
        {
          pull(controller) {
            const saved = JSON.parse(readFileSync(join(privateRoot, `${stageId}.json`))).stage
              .bytes;
            checkpoints.add(saved);
            assert.ok(sent - saved <= 4 * 1024 ** 2);
            if (sent === total) return controller.close();
            controller.enqueue(new Uint8Array(chunk));
            sent += chunk;
          },
        },
        { highWaterMark: 0 },
      ),
    });
    assert.equal(result.bytes, total);
    assert.ok(checkpoints.size < 10, "upload metadata was rewritten for every chunk");
    await store.deleteStage({ stageId, ownerId });
    assert.equal(await store.reservedBytes(), 0);
    // Loss of headroom during a non-checkpoint chunk must still stop the writer.
    content = undefined;
    const second = await store.createStage(request());
    let remaining = 2;
    await assert.rejects(
      store.upload({
        stageId: second.stageId,
        ownerId,
        purpose,
        attemptId: randomUUID(),
        deadlineAt: now + 60000,
        body: new ReadableStream(
          {
            pull(controller) {
              if (!remaining) return controller.close();
              if (--remaining === 0) headroom = 0;
              controller.enqueue(new Uint8Array([7]));
            },
          },
          { highWaterMark: 0 },
        ),
      }),
      { statusCode: 507 },
    );
    assert.equal(await store.reservedBytes(), 2);
    await store.deleteStage({ stageId: second.stageId, ownerId });
    assert.equal(await store.reservedBytes(), 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[3] === "hold") {
  await hold(JSON.parse(process.argv[4]), process.argv[5]);
} else {
  for (const mode of ["writer", "delete", "expiry"]) await check(mode);
  await checkProgress();
  console.log(
    JSON.stringify({ passed: true, kill: "SIGKILL", liveOwnerPreserved: true, reservedBytes: 0 }),
  );
}
