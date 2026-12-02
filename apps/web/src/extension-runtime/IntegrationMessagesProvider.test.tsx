import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider, useNow, useTranslations } from "next-intl";
import { type ReactElement, type ReactNode, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type * as TranslationsModule from "@/integration-api/runtime/useIntegrationTranslations";
import { INTEGRATION_METADATA_REFRESH_MS } from "@/lib/integrationRuntimeQuery";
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
  onlineManager.setOnline(true);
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
    // The code loads alongside the strings, but the slot waits for both.
    await waitFor(() => expect(importMock).toHaveBeenCalled());
    await act(async () => {});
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
    renderWithHostMessages({}, "de", [acme(["de"])], <Probe ns="integrations.acme" k="title" />);
    expect(await screen.findByText("Erdbeben")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "de"), expect.anything());
  });

  it("fetches only English for an English reader", async () => {
    fetchMock.mockResolvedValue(Response.json({ title: "Earthquakes" }));
    renderWithHostMessages(
      {},
      "en",
      [acme(["de", "en"])],
      <Probe ns="integrations.acme" k="title" />,
    );
    expect(await screen.findByText("Earthquakes")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "en"), expect.anything());
  });

  it("fills keys the locale's file lacks from the English file", async () => {
    fetchMock.mockImplementation(async (url) =>
      url.endsWith("/de.json")
        ? Response.json({ title: "Erdbeben", legend: { strong: "Stark" } })
        : Response.json({
            title: "Earthquakes",
            onlyInEnglish: "Only English",
            legend: { strong: "Strong", weak: "Weak" },
          }),
    );
    renderWithHostMessages(
      {},
      "de",
      [acme(["de", "en"])],
      <>
        <Probe ns="integrations.acme" k="title" />
        <Probe ns="integrations.acme" k="onlyInEnglish" />
        <Probe ns="integrations.acme" k="legend.strong" />
        <Probe ns="integrations.acme" k="legend.weak" />
      </>,
    );
    expect(await screen.findByText("Erdbeben")).toBeInTheDocument();
    expect(await screen.findByText("Only English")).toBeInTheDocument();
    expect(screen.getByText("Stark")).toBeInTheDocument();
    expect(screen.getByText("Weak")).toBeInTheDocument();
    expect(screen.queryByText("Earthquakes")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "de"), expect.anything());
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "en"), expect.anything());
  });

  it("holds a slot back until both the locale's and the English file have settled", async () => {
    const english = deferred<Response>();
    fetchMock.mockImplementation(async (url) =>
      url.endsWith("/de.json") ? Response.json({ title: "Erdbeben" }) : english.promise,
    );
    importMock.mockResolvedValue({
      default: { mapLayer: () => <span>{useIntegrationTranslations()("title")}</span> },
    });
    const integration = acme(["de", "en"]);
    const { container } = renderWithHostMessages(
      {},
      "de",
      [integration],
      <IntegrationSlot integration={integration} slot="mapLayer" loadBuiltIn={vi.fn()} />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    english.resolve(Response.json({ title: "Earthquakes" }));
    expect(await screen.findByText("Erdbeben")).toBeInTheDocument();
  });

  it("keeps one file when the other of the pair fails", async () => {
    fetchMock.mockImplementation(async (url) =>
      url.includes("/acme/") === url.endsWith("/en.json")
        ? new Response("unavailable", { status: 503 })
        : Response.json({ title: url.endsWith("/de.json") ? "Erdbeben" : "Earthquakes" }),
    );
    renderWithHostMessages(
      {},
      "de",
      [acme(["de", "en"]), { ...acme(["de", "en"]), id: "other" }],
      <>
        <Probe ns="integrations.acme" k="title" />
        <Probe ns="integrations.other" k="title" />
      </>,
    );
    // acme's English file fails, other's German one: each keeps the file that loaded.
    expect(await screen.findByText("Erdbeben")).toBeInTheDocument();
    expect(await screen.findByText("Earthquakes")).toBeInTheDocument();
    expect(messageErrors()).toHaveLength(2);
  });

  it("retries a file after a failed request, keeping the slot mounted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let mounts = 0;
    const Layer = () => {
      const t = useIntegrationTranslations();
      useEffect(() => {
        mounts += 1;
      }, []);
      return <span>{t.has("title") ? t("title") : "no strings"}</span>;
    };
    importMock.mockResolvedValue({ default: { mapLayer: Layer } });
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValue(Response.json({ title: "Quakes" }));
    const integration = acme(["en"]);
    renderWithHostMessages(
      {},
      "en",
      [integration],
      <IntegrationSlot integration={integration} slot="mapLayer" loadBuiltIn={vi.fn()} />,
    );
    expect(await screen.findByText("no strings")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(INTEGRATION_METADATA_REFRESH_MS));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByText("no strings")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(INTEGRATION_METADATA_REFRESH_MS));
    expect(await screen.findByText("Quakes")).toBeInTheDocument();
    expect(mounts).toBe(1);
    expect(messageErrors()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(INTEGRATION_METADATA_REFRESH_MS * 2));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("logs a 404 for the current digest once and does not retry it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock.mockResolvedValue(Response.json({ error: "Not found" }, { status: 404 }));
    renderWithHostMessages({}, "en", [acme(["en"])], <Probe ns="layers" k="traffic" />);
    await waitFor(() => expect(messageErrors()).toHaveLength(1));
    expect(String(messageErrors()[0]?.[0])).toContain("acme");
    expect(String(messageErrors()[0]?.[0])).toContain("HTTP 404");
    await act(() => vi.advanceTimersByTimeAsync(INTEGRATION_METADATA_REFRESH_MS * 2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(messageErrors()).toHaveLength(1);
  });

  it("requests the files while the browser reports being offline", async () => {
    onlineManager.setOnline(false);
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    importMock.mockResolvedValue({ default: { mapLayer: () => <span>mounted</span> } });
    const integration = acme(["en"]);
    renderWithHostMessages(
      {},
      "en",
      [integration],
      <IntegrationSlot integration={integration} slot="mapLayer" loadBuiltIn={vi.fn()} />,
    );
    expect(await screen.findByText("mounted")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(messagesUrl("acme", D1, "en"), expect.anything());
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

  it("drops a message file whose shape a translator cannot read", async () => {
    const files: Record<string, string> = {
      dotted: JSON.stringify({ "legend.strong": "Strong" }),
      // Deep enough to exhaust a recursive walk, within the size limit.
      deep: `${'{"k":'.repeat(40_000)}"leaf"${"}".repeat(40_000)}`,
      numeric: JSON.stringify({ count: 3 }),
    };
    fetchMock.mockImplementation(async (url) => {
      const id = /integration-files\/([^/]+)\//.exec(url)?.[1] ?? "";
      return new Response(files[id]);
    });
    const integrations = Object.keys(files).map((id) => ({ ...acme(["en"]), id }));
    renderWithHostMessages(
      { layers: { traffic: "Traffic" } },
      "en",
      integrations,
      <Probe ns="layers" k="traffic" />,
    );
    await waitFor(() => expect(messageErrors()).toHaveLength(3));
    expect(screen.getByText("Traffic")).toBeInTheDocument();
    const lines = messageErrors().map(([line]) => String(line));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/dotted .*contains a dot/),
        expect.stringMatching(/deep .*nested deeper than 8 levels/),
        expect.stringMatching(/numeric .*not a string/),
      ]),
    );
    expect(console.error).toHaveBeenCalledTimes(3);
  });

  it("falls back to the name for a labelKey that is no plain label", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ counted: "{n} quakes", tagged: "<b>Quakes</b>", group: { a: "A" } }),
    );
    const { result } = renderLabel({}, [acme(["en"])]);
    const label = (key: string) => result.current({ id: "acme", name: "Acme quakes" }, key, null);
    await waitFor(() => expect(label("group.a")).toBe("A"));
    for (const key of ["counted", "tagged", "group", "constructor", "toString", "group.missing"])
      expect(label(key), key).toBe("Acme quakes");
    expect(console.error).not.toHaveBeenCalled();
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
