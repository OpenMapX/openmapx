import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { renderHook } from "@/test";
import { useIntegrationLabel } from "./integrationLabels";

// jsdom replaces the global URL, which fileURLToPath refuses; resolve the path instead.
const REPO = resolve(fileURLToPath(import.meta.url), "../../../../..");
const INTEGRATIONS = join(REPO, "integrations");
const LOCALES = ["en", "de"] as const;

interface Manifest {
  id: string;
  frontend?: {
    layerSelector?: { labelKey?: string };
    overlay?: { legend?: { titleKey?: string; items?: Array<{ labelKey?: string }> } };
  };
}

/**
 * Every label key an in-tree manifest names, with the host namespace its
 * caller passes. The host loads every in-tree integration as a built-in,
 * whatever its manifest's `quality` says.
 */
function builtInLabelKeys(): Array<{ id: string; key: string; hostNamespace: string | null }> {
  return readdirSync(INTEGRATIONS, { withFileTypes: true }).flatMap((entry) => {
    let manifest: Manifest;
    try {
      manifest = JSON.parse(readFileSync(join(INTEGRATIONS, entry.name, "manifest.json"), "utf8"));
    } catch {
      return [];
    }
    const { layerSelector, overlay } = manifest.frontend ?? {};
    const legend = overlay?.legend;
    const keys = [
      ...(layerSelector?.labelKey
        ? [{ key: layerSelector.labelKey, hostNamespace: "layers" }]
        : []),
      ...(legend?.titleKey ? [{ key: legend.titleKey, hostNamespace: null }] : []),
      ...(legend?.items ?? []).flatMap((item) =>
        item.labelKey ? [{ key: item.labelKey, hostNamespace: null }] : [],
      ),
    ];
    return keys.map((key) => ({ id: manifest.id, ...key }));
  });
}

const FALLBACK = "\0integration name";

describe("built-in integration labels", () => {
  it.each(LOCALES)("resolve to a host message in %s, never to the integration's name", (locale) => {
    const messages = JSON.parse(
      readFileSync(join(REPO, "packages/i18n/locales", `${locale}.json`), "utf8"),
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <NextIntlClientProvider locale={locale} messages={messages}>
        {children}
      </NextIntlClientProvider>
    );
    const { result } = renderHook(() => useIntegrationLabel(), { wrapper });
    const keys = builtInLabelKeys();
    expect(keys.length).toBeGreaterThan(20);

    const fallingBack = keys
      .filter(
        ({ id, key, hostNamespace }) =>
          result.current({ id, name: FALLBACK }, key, hostNamespace) === FALLBACK,
      )
      .map(
        ({ id, key, hostNamespace }) => `${id}: ${hostNamespace ? `${hostNamespace}.` : ""}${key}`,
      );
    expect(fallingBack).toEqual([]);
  });
});
