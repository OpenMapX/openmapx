/**
 * The container's health probe. It answers from this process alone, so web
 * stays healthy while the API is stopped during an update and can show the
 * update status meanwhile.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return new Response("ok", {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
