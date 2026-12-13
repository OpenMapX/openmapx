import { writeFileSync } from "node:fs";

// Start before loading API dependencies. The CLI and the container share
// the host clock. A stalled docker exec must not start work after timeout.
const deadline = Number(process.env.OPENMAPX_EXTENSION_DEADLINE_AT);
const remaining = Math.min(175_000, deadline - Date.now());
const fail = () => process.exit(1);
if (!Number.isSafeInteger(deadline) || remaining <= 0) fail();
setTimeout(fail, remaining).unref();

try {
  // Prefer losing this brief process over losing the API in the same cgroup.
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Some runtimes hide /proc. The CLI also limits this process's V8 heap.
}

process.env.LOG_LEVEL = "silent";
try {
  const { run } = await import("./extension-host-worker.js");
  if (Date.now() >= deadline) fail();
  const result = await run();
  process.stdout.write(JSON.stringify(result) + "\n", (error) => process.exit(error ? 1 : 0));
} catch {
  fail();
}
