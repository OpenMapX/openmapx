import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const { safePostJson } = vi.hoisted(() => ({ safePostJson: vi.fn() }));
vi.mock("@openmapx/core/http/safe-download", async (original) => ({
  ...(await original<typeof import("@openmapx/core/http/safe-download")>()),
  safePostJson,
}));

import { SafePostError } from "@openmapx/core/http/safe-download";
import { appLogger } from "../app-logger";
import { sendWebhook, type WebhookBatch, webhookBody } from "../attention-webhook";

const BATCH: WebhookBatch = {
  batchId: "0193b0c7-1d2e-7c3a-9f00-4b1d2e3f4a5b",
  sentAt: "2026-11-25T10:05:00.000Z",
  items: [
    {
      id: "0193b0c7-0000-7000-8000-000000000001",
      key: "storage-low:data",
      severity: "warning",
      title: "Disk space low (data)",
      raisedAt: "2026-11-25T10:00:00.000Z",
    },
    {
      id: "0193b0c7-0000-7000-8000-000000000002",
      key: "service-unhealthy:valhalla",
      severity: "warning",
      title: "Service valhalla is unhealthy",
      raisedAt: "2026-11-25T09:58:00.000Z",
    },
  ],
};
const HOOK = "https://chat.example/hooks/T0K3N";

const mockSafePost = (implementation: () => Promise<{ status: number }>) =>
  safePostJson.mockImplementation(implementation);
const appLoggerEntries = () => appLogger.getEntries({ limit: 500 }).entries;

afterEach(() => {
  vi.unstubAllEnvs();
  safePostJson.mockReset();
});

describe("webhookBody", () => {
  it("builds the version 1 body, exactly", () => {
    const body = webhookBody(BATCH, "maps.example.org");
    expect(body).toEqual({
      format: "openmapx-attention",
      version: 1,
      batchId: "0193b0c7-1d2e-7c3a-9f00-4b1d2e3f4a5b",
      sentAt: "2026-11-25T10:05:00.000Z",
      message:
        "OpenMapX: 2 problems need attention. Disk space low (data). Service valhalla is unhealthy.",
      items: [
        {
          id: "0193b0c7-0000-7000-8000-000000000001",
          key: "storage-low:data",
          severity: "warning",
          title: "Disk space low (data)",
          url: "https://maps.example.org/admin",
          raisedAt: "2026-11-25T10:00:00.000Z",
        },
        {
          id: "0193b0c7-0000-7000-8000-000000000002",
          key: "service-unhealthy:valhalla",
          severity: "warning",
          title: "Service valhalla is unhealthy",
          url: "https://maps.example.org/admin",
          raisedAt: "2026-11-25T09:58:00.000Z",
        },
      ],
    });
    expect(Object.keys(body).sort()).toEqual([
      "batchId",
      "format",
      "items",
      "message",
      "sentAt",
      "version",
    ]);
    for (const item of body.items)
      expect(Object.keys(item).sort()).toEqual([
        "id",
        "key",
        "raisedAt",
        "severity",
        "title",
        "url",
      ]);
  });

  it("leaves the link out without a domain instead of naming localhost", () => {
    for (const domain of [undefined, "", "  "]) {
      const body = webhookBody(BATCH, domain);
      expect(body.items.map((item) => item.url)).toEqual([null, null]);
      expect(Object.keys(body.items[0] ?? {}).sort()).toContain("url");
    }
  });

  it("words a single problem in the singular", () => {
    const [first] = BATCH.items;
    if (!first) throw new Error("fixture batch is empty");
    expect(webhookBody({ ...BATCH, items: [first] }, "maps.example.org").message).toBe(
      "OpenMapX: 1 problem needs attention. Disk space low (data).",
    );
  });

  // Frozen once released: every later release must read this document, and
  // receivers parse it as the first release wrote it. Never edit the fixture.
  it("matches the committed version 1 document", () => {
    const raw = readFileSync(new URL("../__fixtures__/attention-webhook-v1.json", import.meta.url));
    expect(createHash("sha256").update(raw).digest("hex")).toBe(WEBHOOK_V1_SHA256);
    expect(webhookBody(BATCH, "maps.example.org")).toEqual(JSON.parse(raw.toString("utf8")));
  });
});

describe("sendWebhook", () => {
  it("posts the body to the URL's own host only, without following redirects", async () => {
    vi.stubEnv("DOMAIN", "maps.example.org");
    mockSafePost(async () => ({ status: 204 }));
    expect(await sendWebhook(HOOK, BATCH)).toEqual({ ok: true });
    expect(safePostJson).toHaveBeenCalledExactlyOnceWith(
      HOOK,
      webhookBody(BATCH, "maps.example.org"),
      { allowPrivateHosts: ["chat.example"], maxRedirects: 0, timeoutMs: 10_000 },
    );
  });

  it("sends a null link while DOMAIN is unset", async () => {
    vi.stubEnv("DOMAIN", "");
    mockSafePost(async () => ({ status: 204 }));
    await sendWebhook(HOOK, BATCH);
    expect(safePostJson.mock.calls[0]?.[1].items[0].url).toBeNull();
  });

  it("passes the caller's signal and rethrows its abort instead of reporting a failure", async () => {
    const controller = new AbortController();
    const reason = new Error("run stopped");
    safePostJson.mockImplementation(async (_url, _body, options: { signal?: AbortSignal }) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort(reason);
      throw reason;
    });
    await expect(sendWebhook(HOOK, BATCH, { signal: controller.signal })).rejects.toBe(reason);
    expect(JSON.stringify(appLoggerEntries())).not.toContain("run stopped");
  });

  it("records only a code when the receiver fails, and logs no URL", async () => {
    mockSafePost(async () => ({ status: 500 }));
    expect(await sendWebhook(HOOK, BATCH)).toEqual({ ok: false, code: "http_500" });
    expect(JSON.stringify(appLoggerEntries())).not.toContain("T0K3N");
  });

  it("counts a redirect as a failure", async () => {
    mockSafePost(async () => ({ status: 302 }));
    expect(await sendWebhook(HOOK, BATCH)).toEqual({ ok: false, code: "http_302" });
  });

  it.each(["timeout", "refused", "dns"] as const)("reports %s by its code", async (code) => {
    mockSafePost(async () => {
      throw new SafePostError(code);
    });
    expect(await sendWebhook(HOOK, BATCH)).toEqual({ ok: false, code });
    expect(JSON.stringify(appLoggerEntries())).not.toContain("T0K3N");
  });

  it("refuses an unexpected error without echoing it", async () => {
    mockSafePost(async () => {
      throw new Error(`socket closed for ${HOOK}`);
    });
    expect(await sendWebhook(HOOK, BATCH)).toEqual({ ok: false, code: "refused" });
    expect(JSON.stringify(appLoggerEntries())).not.toContain("T0K3N");
  });

  it("refuses a URL it cannot parse without calling out", async () => {
    expect(await sendWebhook("not a url T0K3N", BATCH)).toEqual({ ok: false, code: "refused" });
    expect(safePostJson).not.toHaveBeenCalled();
  });
});

const WEBHOOK_V1_SHA256 = "4f4a2f85a69a5c99325861812d00341875e88153a201d11b3c952d6ce9c0ea21";
