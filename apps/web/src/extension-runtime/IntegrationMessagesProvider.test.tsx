import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider, useNow, useTranslations } from "next-intl";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type * as TranslationsModule from "@/integration-api/runtime/useIntegrationTranslations";
import type * as MessagesModule from "./IntegrationMessagesProvider";
import type * as SlotModule from "./IntegrationSlot";
import type * as LabelsModule from "./integrationLabels";

vi.mock("./importInstalledModule");
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({ apiUrl: "https://api.example.test" }),
  useEnv: () => ({ apiUrl: "https://api.example.test" }),
}));

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);

function acme(messageLocales: string[], digest = D1): IntegrationMetadata {
  return {
    id: "acme",
    name: "Acme quakes",
    domains: ["map-overlay"],
    isBuiltIn: false,
    enabled: true,
    frontend: { mapLayer: true },
    files: { digest, webEntry: "dist/web/index.mjs", messageLocales },
  };
}

function builtIn(id: string, files?: IntegrationMetadata["files"]): IntegrationMetadata {
  return {
    id,
    name: id,
    domains: ["map-overlay"],
    isBuiltIn: true,
    enabled: true,
    frontend: { mapLayer: true },
    ...(files ? { files } : {}),
  };
}

// The message cache, the module cache and the lazy slots live for the page,
// so every test gets fresh copies of the runtime modules.
let IntegrationMessagesProvider: typeof MessagesModule.IntegrationMessagesProvider;
let IntegrationSlot: typeof SlotModule.IntegrationSlot;
let useIntegrationLabel: typeof LabelsModule.useIntegrationLabel;
let useIntegrationTranslations: typeof TranslationsModule.useIntegrationTranslations;
let IntegrationRegistry: typeof import("@openmapx/integration-framework").IntegrationRegistry;
let IntegrationRegistryContext: typeof import("@openmapx/integration-framework/react").IntegrationRegistryContext;
let importMock: Mock<(url: string) => Promise<unknown>>;
let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;
let client: QueryClient;

function Tree({
  hostMessages,
  locale,
  integrations,
  children,
}: {
  hostMessages: Record<string, unknown>;
  locale: string;
  integrations: IntegrationMetadata[];
  children: ReactNode;
}): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale={locale} messages={hostMessages}>
        <IntegrationRegistryContext.Provider value={new IntegrationRegistry(integrations)}>
          <IntegrationMessagesProvider>{children}</IntegrationMessagesProvider>
        </IntegrationRegistryContext.Provider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

function renderWithHostMessages(
  hostMessages: Record<string, unknown>,
  locale: string,
  integrations: IntegrationMetadata[],
  children: ReactNode,
) {
  const result = render(
    <Tree hostMessages={hostMessages} locale={locale} integrations={integrations}>
      {children}
    </Tree>,
  );
  return {
    ...result,
    rerenderWith: (next: ReactNode, nextIntegrations = integrations) =>
      result.rerender(
        <Tree hostMessages={hostMessages} locale={locale} integrations={nextIntegrations}>
          {next}
        </Tree>,
      ),
  };
}

function renderLabel(
  hostMessages: Record<string, unknown>,
  integrations: IntegrationMetadata[],
  locale = "en",
) {
  return renderHook(() => useIntegrationLabel(), {
    wrapper: ({ children }) => (
      <Tree hostMessages={hostMessages} locale={locale} integrations={integrations}>
        {children}
      </Tree>
    ),
  });
}

function Probe({ ns, k }: { ns?: string; k: string }) {
  const t = useTranslations(ns);
  return <span>{t(k)}</span>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function messagesUrl(id: string, digest: string, locale: string): string {
  return `https://api.example.test/api/integration-files/${id}/${digest}/messages/${locale}.json`;
}

/** The provider's own log lines. */
function messageErrors(): unknown[][] {
  return vi
    .mocked(console.error)
    .mock.calls.filter(([first]) => typeof first === "string" && first.startsWith("[integration]"));
}

beforeEach(async () => {
  vi.resetModules();
  ({ IntegrationMessagesProvider } = await import("./IntegrationMessagesProvider"));
  ({ IntegrationSlot } = await import("./IntegrationSlot"));
  ({ useIntegrationLabel } = await import("./integrationLabels"));
  ({ useIntegrationTranslations } = await import(
    "@/integration-api/runtime/useIntegrationTranslations"
  ));
  ({ IntegrationRegistry } = await import("@openmapx/integration-framework"));
  ({ IntegrationRegistryContext } = await import("@openmapx/integration-framework/react"));
  importMock = vi.mocked((await import("./importInstalledModule")).importInstalledModule);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  client = new QueryClient();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("IntegrationMessagesProvider", () => {
  it("serves an installed integration's messages under integrations.<id>", async () => {
    fetchMock.mockResolvedValue(Response.json({ title: "Quakes", legend: { strong: "Strong" } }));
    renderWithHostMessages(
      { layers: { traffic: "Traffic" } },
      "en",
      [acme(["en"])],
      <>
        <Probe ns="integrations.acme" k="legend.strong" />
        <Probe ns="layers" k="traffic" />
      </>,
    );
    expect(await screen.findByText("Strong")).toBeInTheDocument();
    expect(screen.getByText("Traffic")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/api/integration-files/acme/${D1}/messages/en.json`),
      expect.anything(),
    );
  });

  it("loads a built-in's messages and scopes useIntegrationTranslations to it", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ reportButton: "Report", dialog: { send: "Send" } }),
    );
    const Layer = () => {
      const t = useIntegrationTranslations();
      const dialog = useIntegrationTranslations("dialog");
      return (
        <span>
          {t("reportButton")} / {dialog("send")}
        </span>
      );
    };
    const crowd = builtIn("crowd", { digest: D1, messageLocales: ["en"] });
    renderWithHostMessages(
      {},
      "en",
      [crowd],
      <IntegrationSlot
        integration={crowd}
        slot="mapLayer"
        loadBuiltIn={async () => ({ default: Layer })}
      />,
    );
    expect(await screen.findByText("Report / Send")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("crowd", D1, "en"), expect.anything());
    expect(importMock).not.toHaveBeenCalled();
  });

  it("holds a slot back until its messages have settled", async () => {
    importMock.mockResolvedValue({
      default: { mapLayer: () => <span>{useIntegrationTranslations()("title")}</span> },
    });
    const pending = deferred<Response>();
    fetchMock.mockReturnValue(pending.promise);
    const integration = acme(["en"]);
    const slot = (
      <IntegrationSlot integration={integration} slot="mapLayer" loadBuiltIn={vi.fn()} />
    );
    const { container, unmount } = renderWithHostMessages({}, "en", [integration], slot);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(importMock).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
    pending.resolve(Response.json({ title: "Quakes" }));
    expect(await screen.findByText("Quakes")).toBeInTheDocument();
    unmount();

    // A failed request settles as well: the slot mounts without the strings.
    client.clear();
    const other = { ...acme(["en"]), id: "other" };
    const failing = deferred<Response>();
    fetchMock.mockReturnValue(failing.promise);
    importMock.mockResolvedValue({ default: { mapLayer: () => <span>mounted</span> } });
    renderWithHostMessages(
      {},
      "en",
      [other],
      <IntegrationSlot integration={other} slot="mapLayer" loadBuiltIn={vi.fn()} />,
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(messagesUrl("other", D1, "en"), expect.anything()),
    );
    expect(screen.queryByText("mounted")).toBeNull();
    failing.reject(new TypeError("Failed to fetch"));
    expect(await screen.findByText("mounted")).toBeInTheDocument();
    expect(messageErrors()).toHaveLength(1);
    expect(String(messageErrors()[0]?.[0])).toContain("other");
  });

  it("falls back to English when the locale is not shipped", async () => {
    fetchMock.mockResolvedValue(Response.json({ title: "Earthquakes" }));
    renderWithHostMessages({}, "de", [acme(["en"])], <Probe ns="integrations.acme" k="title" />);
    expect(await screen.findByText("Earthquakes")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "en"), expect.anything());
  });

  it("fetches the current locale when it is shipped", async () => {
    fetchMock.mockResolvedValue(Response.json({ title: "Erdbeben" }));
    renderWithHostMessages(
      {},
      "de",
      [acme(["de", "en"])],
      <Probe ns="integrations.acme" k="title" />,
    );
    expect(await screen.findByText("Erdbeben")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "de"), expect.anything());
  });

  it("fetches nothing for an integration without message files", async () => {
    const { result } = renderLabel({ layers: {} }, [
      acme([]),
      { ...acme([]), id: "bare", files: undefined },
      builtIn("native"),
      { ...acme(["en"]), id: "off", enabled: false },
      { ...acme(["fr"]), id: "french" },
    ]);
    await act(async () => {});
    expect(result.current({ id: "acme", name: "Acme quakes" }, "quakes", "layers")).toBe(
      "Acme quakes",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers the integration's key, then the host's, for a labelKey", async () => {
    fetchMock.mockResolvedValue(Response.json({ quakes: "Quakes", traffic: "Acme traffic" }));
    const { result } = renderLabel({ layers: { traffic: "Traffic", quakes: "Host quakes" } }, [
      acme(["en"]),
      builtIn("overlay-traffic"),
    ]);
    await waitFor(() =>
      expect(result.current({ id: "acme", name: "Acme quakes" }, "quakes", "layers")).toBe(
        "Quakes",
      ),
    );
    expect(
      result.current({ id: "overlay-traffic", name: "Traffic flow" }, "traffic", "layers"),
    ).toBe("Traffic");
    expect(result.current({ id: "acme", name: "Acme quakes" }, "traffic", "layers")).toBe(
      "Acme traffic",
    );
  });

  it("resolves a root key when no host namespace is given", () => {
    const { result } = renderLabel({ legend: { strong: "Strong" } }, [builtIn("native")]);
    expect(result.current({ id: "native", name: "Native" }, "legend.strong", null)).toBe("Strong");
    expect(result.current({ id: "native", name: "Native" }, undefined, null)).toBe("Native");
  });

  it("falls back to the integration name when no catalogue has the key", async () => {
    // No messages shipped, a labelKey declared that the host catalogue lacks.
    const { result } = renderLabel({ layers: { traffic: "Traffic" } }, [acme([])], "de");
    const label = result.current;
    expect(label({ id: "acme", name: "Acme quakes" }, "missing", "layers")).toBe("Acme quakes");
    expect(label({ id: "acme", name: "Acme quakes" }, "missing", null)).toBe("Acme quakes");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("drops a message file that is not a JSON object", async () => {
    fetchMock.mockResolvedValue(
      new Response("[]", { headers: { "content-type": "application/json" } }),
    );
    const integration = acme(["en"]);
    importMock.mockResolvedValue({ default: { mapLayer: () => <span>mounted</span> } });
    renderWithHostMessages(
      { layers: { traffic: "Traffic" } },
      "en",
      [integration],
      <>
        <Probe ns="layers" k="traffic" />
        <IntegrationSlot integration={integration} slot="mapLayer" loadBuiltIn={vi.fn()} />
      </>,
    );
    expect(await screen.findByText("mounted")).toBeInTheDocument();
    expect(screen.getByText("Traffic")).toBeInTheDocument();
    expect(messageErrors()).toHaveLength(1);
    expect(String(messageErrors()[0]?.[0])).toContain("acme");
  });

  it("drops a message file larger than 256 KiB", async () => {
    fetchMock.mockResolvedValue(Response.json({ title: "x".repeat(256 * 1024) }));
    const { result } = renderLabel({}, [acme(["en"])]);
    await waitFor(() => expect(messageErrors()).toHaveLength(1));
    expect(result.current({ id: "acme", name: "Acme quakes" }, "title", null)).toBe("Acme quakes");
  });

  it("drops a 404 for a superseded digest without a log line", async () => {
    const stale = deferred<Response>();
    fetchMock.mockImplementation(async (url) =>
      url.includes(D1) ? stale.promise : Response.json({ title: "Quakes v2" }),
    );
    const { rerenderWith } = renderWithHostMessages(
      {},
      "en",
      [acme(["en"], D1)],
      <Probe ns="integrations.acme" k="title" />,
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "en"), expect.anything()),
    );
    rerenderWith(<Probe ns="integrations.acme" k="title" />, [acme(["en"], D2)]);
    expect(await screen.findByText("Quakes v2")).toBeInTheDocument();
    stale.resolve(Response.json({ error: "Not found" }, { status: 404 }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(messageErrors()).toHaveLength(0);
    expect(screen.getByText("Quakes v2")).toBeInTheDocument();
  });

  it("does not freeze the clock", async () => {
    fetchMock.mockResolvedValue(Response.json({ title: "Quakes" }));
    const start = Date.now();
    const Clock = ({ label, interval }: { label: string; interval?: number }) => {
      const now = useNow(interval ? { updateInterval: interval } : undefined);
      return <span data-testid={label}>{now.getTime() - start >= 2000 ? "later" : "start"}</span>;
    };
    const { rerenderWith } = renderWithHostMessages(
      {},
      "en",
      [acme(["en"])],
      <Probe ns="integrations.acme" k="title" />,
    );
    await screen.findByText("Quakes");
    vi.useFakeTimers({ now: start });
    rerenderWith(
      <>
        <Probe ns="integrations.acme" k="title" />
        <Clock label="ticking" interval={1000} />
      </>,
    );
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByTestId("ticking").textContent).toBe("later");
    // A component mounted later reads the current time, not the time the provider mounted.
    rerenderWith(
      <>
        <Probe ns="integrations.acme" k="title" />
        <Clock label="ticking" interval={1000} />
        <Clock label="fresh" />
      </>,
    );
    expect(screen.getByTestId("fresh").textContent).toBe("later");
  });
});
