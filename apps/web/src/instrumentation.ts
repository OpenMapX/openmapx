/** Guard server component API requests without replacing Next's fetch implementation. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installServerDispatchGuard } = await import("@openmapx/core/http/server-dispatch");
    installServerDispatchGuard();
  }
}
