import type { ConditionsAdministration } from "@openmapx/core/api-contracts";
import * as sample from "@openmapx/core/conditions-administration/testing";
import { de, en } from "@openmapx/i18n";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  createTestQueryClient,
  render,
  screen,
  userEvent,
  waitFor,
  within,
} from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { ConditionsPage } from "./ConditionsPage";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => toast }));

const administration: ConditionsAdministration = {
  state: "ready",
  serviceId: "ingest",
  version: "0.13.0",
  instanceId: "maps.example.org",
  heavy: { serviceId: "ingest-heavy", state: "enabled" },
};
type Reply = Response | Promise<Response>;
interface Sent {
  method: string;
  path: string;
  body: unknown;
}
let sent: Sent[];
let replies: Record<string, (body: never) => Reply>;
let client: QueryClient;

const failure = (status: number, code: string, error = "the service says why") =>
  Response.json({ error, code }, { status });
const configuration = {
  format: "openconditions-configuration/1",
  instance: "maps.example.org",
  feeds: {},
  capacity: { databaseBytes: 2e11 },
};

beforeEach(() => {
  sent = [];
  toast.mockReset();
  client = createTestQueryClient();
  replies = {
    "GET ": () => Response.json(administration),
    "GET /status": () => Response.json(sample.status),
    "GET /feeds": () => Response.json(sample.manyFeeds(260)),
    "GET /configuration": () => Response.json(configuration),
    "GET /accounts": () => Response.json(sample.accounts),
    "GET /costs": () => Response.json({ capacity: sample.capacity }),
    "GET /decisions": () =>
      Response.json([{ ...sample.decisions[0], actorName: "Ada" }, sample.decisions[1]]),
    "POST /preview": () => Response.json(sample.preview),
    "POST /apply": () => Response.json(sample.decisions[0]),
  };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = new URL(input).pathname.replace("/api/admin/conditions", "");
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    sent.push({ method, path, body });
    const detail = /^\/feeds\/(.+)$/.exec(path)?.[1];
    const reply = replies[`${method} ${path}`];
    if (detail && !reply) return Response.json(sample.feedDetail(detail));
    return reply ? reply(body as never) : failure(404, "CONDITIONS_NOT_FOUND");
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

function open(tab = "", locale: "en" | "de" = "en") {
  adminTestHistory.reset(`/admin/data/conditions${tab}`);
  return render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "en" ? en : de}
        timeZone="Europe/Berlin"
      >
        <ConditionsPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}
const requests = (method: string, path: string) =>
  sent.filter((request) => request.method === method && request.path === path);
const button = (name: string | RegExp, scope = screen as Pick<typeof screen, "getByRole">) =>
  scope.getByRole("button", { name });

/** Opens the review of the one feed that waits for it, as an administrator gets there. */
async function reviewFeed(user: ReturnType<typeof userEvent.setup>) {
  open("?tab=feeds");
  await user.type(await screen.findByRole("textbox", { name: "Search feeds" }), "ndw events");
  await user.click(await screen.findByRole("checkbox", { name: "Select NDW (Netherlands)" }));
  await user.click(button("Review and approve (1)"));
  return screen.findByRole("dialog", { name: "Review and approve feeds" });
}
async function accept(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  await user.click(await within(dialog).findByRole("checkbox", { name: /I have read the terms/ }));
  const reason = within(dialog).getByRole("textbox", { name: /Reason/ });
  await user.clear(reason);
  await user.type(reason, "roadworks");
}

describe("an installation that cannot be administered here", () => {
  it.each([
    ["remote", "OpenConditions is read from another server", /Its operator decides/],
    ["not_installed", "OpenConditions is not installed", /Install the extension/],
    ["disabled", "OpenConditions is turned off", /Enable the extension/],
    ["service_off", "No local OpenConditions service runs", /Enable it on the host/],
    ["unsupported", "This OpenConditions version cannot be administered here", /0\.12\.0/],
    ["not_reachable", "OpenMapX cannot reach the service", /Review the extension’s grants/],
    ["not_provisioned", "The administration is not set up yet", /start the API again/],
  ] as const)("says why while it is %s and asks for nothing else", async (state, title, why) => {
    replies["GET "] = () =>
      Response.json({
        ...administration,
        state,
        version: "0.12.0",
        remoteEndpoint: "https://conditions.example.org/api",
      });
    open();
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.getByText(why)).toBeVisible();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(sent.map(({ path }) => path)).toEqual([""]);
  });
});

describe("status", () => {
  it("compares what was decided with what each process took up", async () => {
    open();
    expect(await screen.findByText("Revision 12")).toBeVisible();
    const processes = within(screen.getByRole("table", { name: "Processes" }));
    expect(processes.getByText("Up to date at 12")).toBeVisible();
    expect(processes.getByText("At 11, decided is 12")).toBeVisible();
    expect(processes.getByText(/its importer did not start/)).toHaveAttribute("lang", "en");
    const waiting = within(screen.getByRole("table", { name: "Feeds that stand still" }));
    expect(waiting.getAllByRole("row")).toHaveLength(5);
    expect(screen.getByLabelText("3 feeds need attention")).toBeVisible();
    await userEvent.click(waiting.getByRole("button", { name: "Open nl-ndw-events" }));
    expect(adminTestHistory.read()).toContain("tab=feeds&source=nl-ndw-events");
  });

  it("says in the reader's language why a feed stands still, and shows a code it does not know", async () => {
    const [first, ...others] = sample.status.feeds;
    replies["GET /status"] = () =>
      Response.json({
        ...sample.status,
        feeds: [
          { ...first, problem: { code: "later", message: "its importer needs a newer service" } },
          ...others.map((feed) =>
            feed.id === "fi-fintraffic-flow"
              ? { ...feed, blocked: undefined, data: { lastOutcome: "held" } }
              : feed.id === "osm-parking"
                ? { ...feed, problem: { code: "slot", message: "another description" } }
                : feed,
          ),
        ],
      });
    open("", "de");
    const waiting = within(await screen.findByRole("table", { name: "Stillstehende Feeds" }));
    expect(waiting.getByText("its importer needs a newer service")).toHaveAttribute("lang", "en");
    expect(waiting.getByText("Der Importer dieses Feeds läuft dort nicht.")).toBeVisible();
    expect(waiting.getByText(/passt nicht zu dem, was diese Version/)).toBeVisible();
    expect(waiting.getByText(/Nicht freigegeben/)).toBeVisible();
    expect(waiting.getByText(/Dieser Feed wartet auf Zugangsdaten: sg-lta.api_key/)).toBeVisible();
    expect(waiting.getByText(/ist kein Platz/)).toBeVisible();
    expect(screen.getByLabelText("6 Feeds brauchen Aufmerksamkeit")).toBeVisible();
  });

  it("shows how current the data of each selected feed is, what is out of date first", async () => {
    open();
    const data = within(await screen.findByRole("table", { name: "Data of the selected feeds" }));
    const rows = data.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toHaveTextContent(/fi-fintraffic-flow.*Nothing new.*Out of date since/);
    expect(rows[1]).toHaveTextContent(/Not polled yet.*Unknown/);
    expect(rows[4]).toHaveTextContent(/fi-digitraffic-events.*New data.*Until/);
    // Nobody read it for days, which makes it old and not out of date.
    expect(rows[5]).toHaveTextContent(/osm-parking.*New data.*12\/29\/2026.*On demand$/);
  });

  it("says that assigned feeds wait while the second process is off", async () => {
    replies["GET "] = () =>
      Response.json({ ...administration, heavy: { ...administration.heavy, state: "off" } });
    replies["GET /status"] = () =>
      Response.json({ ...sample.status, roles: sample.status.roles.slice(0, 1) });
    open();
    expect(await screen.findByText(/1 feed is assigned to the second process/)).toBeVisible();
    expect(screen.getByText(/is installed and turned off/)).toBeVisible();
  });

  it("explains a restored instance that is held", async () => {
    replies["GET /status"] = () => Response.json({ ...sample.status, recovery: sample.recovery });
    open();
    expect(await screen.findByText("This instance was restored and is held")).toBeVisible();
    expect(screen.getByText(/Then resume the instance on the host/)).toBeVisible();
    expect(screen.getByText("hourly speeds")).toBeVisible();
  });

  it("says that nothing was sent when the service does not answer, and tries again", async () => {
    replies["GET /status"] = () => failure(502, "CONDITIONS_UNREACHABLE");
    open();
    expect(await screen.findByText(/does not answer. Nothing was sent/)).toBeVisible();
    replies["GET /status"] = () => Response.json(sample.status);
    await userEvent.click(button("Retry"));
    expect(await screen.findByText("Revision 12")).toBeVisible();
  });
});

describe("feeds", () => {
  it("keeps a list of more than 250 feeds usable", async () => {
    const user = userEvent.setup();
    open("?tab=feeds");
    const table = await screen.findByRole("table", { name: "Feeds of the installed release" });
    await within(table).findByRole("button", { name: "NDW (Netherlands)" });
    // What needs a decision stands before the rest of the catalogue.
    const rows = within(table).getAllByRole("rowheader");
    expect(rows[0]).toHaveTextContent("NDW (Netherlands)");
    // One page of rows, whatever the catalogue holds.
    expect(within(table).getAllByRole("row")).toHaveLength(26);
    expect(screen.getByText("260 of 260 feeds")).toBeVisible();

    await user.type(screen.getByRole("textbox", { name: "Search feeds" }), "ndw speed");
    expect(await screen.findByText("1 of 260 feeds")).toBeVisible();
    await user.click(button("Clear"));
    await user.type(screen.getByRole("textbox", { name: "Search feeds" }), "openstreetmap");
    expect(await screen.findByText("Parking, parking, on demand")).toBeVisible();
    await user.click(button("Clear"));
    await user.click(screen.getByRole("combobox", { name: "Standing" }));
    await user.click(await screen.findByRole("option", { name: "Needs attention" }));
    // One waits for a review and one for a credential.
    expect(await screen.findByText("2 of 260 feeds")).toBeVisible();
    expect(adminTestHistory.read()).toContain("filter=attention");
  });

  it("acts only on what the filter still shows", async () => {
    const user = userEvent.setup();
    open("?tab=feeds");
    await user.click(
      await screen.findByRole("checkbox", { name: "Select all feeds on this page" }),
    );
    expect(screen.getByText("25 feeds selected")).toBeVisible();
    await user.type(screen.getByRole("textbox", { name: "Search feeds" }), "ndw events");
    expect(await screen.findByText("1 feed selected")).toBeVisible();
  });

  it("reaches a feed, its review and the way back with the keyboard alone", async () => {
    const user = userEvent.setup();
    open("?tab=feeds");
    const search = await screen.findByRole("textbox", { name: "Search feeds" });
    await screen.findByRole("button", { name: "NDW (Netherlands)" });
    search.focus();
    await user.keyboard("ndw events");
    await screen.findByText("1 of 260 feeds");
    for (
      let step = 0;
      step < 15 && document.activeElement?.textContent !== "NDW (Netherlands)";
      step += 1
    )
      await user.tab();
    expect(button("NDW (Netherlands)")).toHaveFocus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "NDW (Netherlands)" });
    expect(within(dialog).getByText("terms.licence: CC-BY-4.0 → CC0-1.0")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("changes settings without accepting terms, and keeps the settings it does not show", async () => {
    const user = userEvent.setup();
    open("?tab=feeds&source=nl-ndw-flow");
    const dialog = await screen.findByRole("dialog", { name: "NDW traffic speed (Netherlands)" });
    await user.click(
      await within(dialog).findByRole("checkbox", { name: "Past speeds and weekly profiles" }),
    );
    await user.type(
      within(dialog).getByRole("textbox", { name: "Seconds between requests (main)" }),
      "300",
    );
    await user.click(button("Review change", within(dialog)));
    await waitFor(() => expect(requests("POST", "/preview")).toHaveLength(1));
    expect(requests("POST", "/preview")[0]?.body).toEqual({
      change: {
        feeds: {
          "nl-ndw-flow": {
            role: "heavy",
            options: { outputs: ["speeds"] },
            cadence: { main: 300 },
            approve: false,
          },
        },
      },
    });
  });

  it("offers what the feed has, within its publisher's bounds", async () => {
    const user = userEvent.setup();
    open("?tab=feeds&source=nl-ndw-flow");
    const dialog = within(
      await screen.findByRole("dialog", { name: "NDW traffic speed (Netherlands)" }),
    );
    expect(await dialog.findByText("Not polled yet")).toBeVisible();
    const box = (name: string) => dialog.getByRole("checkbox", { name });
    await user.click(box("Vehicle counts and occupancy"));
    await user.click(box("Each lane and vehicle class"));
    // The history is of the speeds and goes with them. Lanes still have the counts.
    await user.click(box("Speeds and levels of service"));
    expect(
      box("Past speeds and weekly profiles (needs Speeds and levels of service)"),
    ).toBeDisabled();
    expect(box("Each lane and vehicle class")).toBeChecked();

    const interval = dialog.getByRole("textbox", { name: "Seconds between requests (sites)" });
    expect(interval).toHaveAccessibleDescription(/Empty keeps 5 min/);
    await user.type(interval, "60");
    expect(interval).toBeInvalid();
    expect(dialog.getByRole("button", { name: "Review change" })).toBeDisabled();
    await user.clear(interval);
    await user.click(dialog.getByRole("button", { name: "Review change" }));
    await waitFor(() => expect(requests("POST", "/preview")).toHaveLength(1));
    expect(requests("POST", "/preview")[0]?.body).toMatchObject({
      change: { feeds: { "nl-ndw-flow": { options: { outputs: ["volumes", "channels"] } } } },
    });
  });

  it("starts from what is set, and offers no parts where a feed has none", async () => {
    const user = userEvent.setup();
    open("?tab=feeds&source=osm-parking");
    const dialog = within(await screen.findByRole("dialog", { name: "OpenStreetMap parking" }));
    const limit = await dialog.findByRole("textbox", { name: "Requests per minute at most" });
    expect(limit).toHaveValue("20");
    expect(limit).toHaveAccessibleDescription("Empty keeps the publisher’s limit of 30.");
    expect(dialog.queryByRole("group", { name: "Keep" })).toBeNull();
    expect(dialog.getByRole("checkbox", { name: "Keep raw files" })).toBeChecked();
    await user.type(limit, "0");
    expect(limit).toBeInvalid();
    // Everything the form shows came with the feed itself.
    expect(requests("GET", "/configuration")).toHaveLength(0);
  });

  it("shows an on-demand feed as one, and not as out of date", async () => {
    open("?tab=feeds&source=osm-parking");
    const dialog = within(await screen.findByRole("dialog", { name: "OpenStreetMap parking" }));
    expect(await dialog.findByText(/Its data is as old as the last read/)).toBeVisible();
    expect(await dialog.findByText(/Last confirmed: 12\/29\/2026/)).toBeVisible();
    expect(dialog.queryByText(/Out of date/)).toBeNull();
    // Its addresses are settings and no credentials.
    expect(dialog.getByText(/^overpass.urls: https:\/\/overpass-api.de/)).toBeVisible();
    expect(dialog.queryByText("Credentials sent")).toBeNull();
    expect(dialog.queryByText("Interval")).toBeNull();
  });

  it("leaves out what a feed does not have", async () => {
    const feed = sample.feedDetail("fi-digitraffic-events");
    replies["GET /feeds/fi-digitraffic-events"] = () =>
      Response.json({ ...feed, choices: { ...feed?.choices, keepsRaw: false } });
    open("?tab=feeds&source=fi-digitraffic-events");
    const dialog = within(await screen.findByRole("dialog", { name: "Digitraffic (Finland)" }));
    expect(
      await dialog.findByRole("textbox", { name: "Requests per minute at most" }),
    ).toHaveAccessibleDescription("The publisher states no limit. Empty sets none.");
    expect(dialog.queryByRole("checkbox", { name: "Keep raw files" })).toBeNull();
  });

  it("pauses with a reason and passes on why the service refused", async () => {
    const user = userEvent.setup();
    replies["POST /pause"] = () => failure(422, "CONDITIONS_REFUSED", "nothing to pause");
    open("?tab=feeds");
    await user.click(await screen.findByRole("checkbox", { name: "Select Digitraffic (Finland)" }));
    await user.click(button("Pause (1)"));
    const dialog = await screen.findByRole("dialog", { name: "Pause (1)" });
    expect(button("Pause", within(dialog))).toBeDisabled();
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "maintenance");
    await user.click(button("Pause", within(dialog)));
    expect(await within(dialog).findByText(/nothing to pause/)).toBeVisible();
    expect(requests("POST", "/pause")[0]?.body).toEqual({
      ids: ["fi-digitraffic-events"],
      reason: "maintenance",
    });
    replies["POST /pause"] = () => Response.json(sample.decisions[0]);
    await user.click(button("Pause", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("1 feed paused"));
  });
});

describe("the review of a change", () => {
  it("applies exactly what was shown, once the terms are accepted and a reason is given", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    expect(await within(dialog).findByText("opendata.ndw.nu")).toBeInTheDocument();
    expect(button("Apply", within(dialog))).toBeDisabled();
    await accept(user, dialog);
    await user.click(button("Apply", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Applied at revision 12"));
    expect(requests("POST", "/apply")).toEqual([
      expect.objectContaining({
        body: {
          change: { feeds: { "nl-ndw-events": {} } },
          expected: { revision: 12, digest: sample.DIGESTS.preview },
          reason: "roadworks",
        },
      }),
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows what is taken away first, and asks for approval of new code by its publisher", async () => {
    const user = userEvent.setup();
    replies["POST /preview"] = () => Response.json(sample.releasePreview);
    open("?tab=importers");
    await user.click(await screen.findByRole("button", { name: "Review installation" }));
    const dialog = await screen.findByRole("dialog", { name: "Install importer release 12" });
    await within(dialog).findByText("Takes effect first");
    expect(within(dialog).getByText("fi-digitraffic-events: Its terms allow less.")).toBeVisible();
    const headings = within(dialog)
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings.slice(0, 3)).toEqual([
      "Takes effect first",
      "Importer release",
      "1 feed changes",
    ]);
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "update");
    expect(button("Apply", within(dialog))).toBeDisabled();
    await user.click(
      within(dialog).getByRole("checkbox", {
        name: "I trust OpenConditions and accept these importers",
      }),
    );
    await user.click(button("Apply", within(dialog)));
    await waitFor(() => expect(requests("POST", "/apply")).toHaveLength(1));
    expect(requests("POST", "/apply")[0]?.body).toMatchObject({
      code: { publisher: "OpenConditions", digests: [sample.DIGESTS.importer] },
    });
  });

  it("explains blockers and offers nothing to apply", async () => {
    const user = userEvent.setup();
    replies["POST /preview"] = () =>
      Response.json({ ...sample.preview, blockers: sample.blockers });
    const dialog = await reviewFeed(user);
    expect(
      await within(dialog).findByText("This cannot be applied until you resolve"),
    ).toBeVisible();
    expect(within(dialog).getByText(/It passes a limit you declared/)).toBeVisible();
    expect(within(dialog).getByText(/or raise the limit/)).toHaveAttribute("lang", "en");
    expect(within(dialog).queryByRole("textbox", { name: /Reason/ })).toBeNull();
    expect(button("Apply", within(dialog))).toBeDisabled();
  });

  it("shows a stale change afresh and asks again", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = () => failure(409, "CONDITIONS_STALE");
    const digest = "d".repeat(64);
    replies["POST /preview"] = () => Response.json({ ...sample.preview, revision: 13, digest });
    await user.click(button("Apply", within(dialog)));
    expect(
      await within(dialog).findByText(/Something else changed since the preview/),
    ).toBeVisible();
    // Accepting the earlier preview accepts nothing of this one.
    expect(
      within(dialog).getByRole("checkbox", { name: /I have read the terms/ }),
    ).not.toBeChecked();
    expect(button("Apply", within(dialog))).toBeDisabled();
    replies["POST /apply"] = () => Response.json(sample.decisions[0]);
    await accept(user, dialog);
    await user.click(button("Apply", within(dialog)));
    await waitFor(() => expect(requests("POST", "/apply")).toHaveLength(2));
    expect(requests("POST", "/apply")[1]?.body).toMatchObject({
      expected: { revision: 13, digest },
    });
  });

  it("looks up what became of an apply whose answer was lost", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = () => failure(502, "CONDITIONS_UNCERTAIN");
    await user.click(button("Apply", within(dialog)));
    await user.click(await within(dialog).findByRole("button", { name: "Look up the result" }));
    expect(await within(dialog).findByText(/Nothing of this preview is in force/)).toBeVisible();
    replies["POST /apply"] = () => failure(502, "CONDITIONS_UNCERTAIN");
    await user.click(button("Apply", within(dialog)));
    replies[`GET /decisions/${sample.DIGESTS.preview}`] = () => Response.json(sample.decisions[0]);
    await user.click(await within(dialog).findByRole("button", { name: "Look up the result" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Applied at revision 12"));
  });

  it("says when only the restrictions are in force", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = () =>
      Response.json({
        ...sample.decisions[0],
        outcome: "restricted",
        result: { blockers: sample.blockers },
      });
    await user.click(button("Apply", within(dialog)));
    expect(await within(dialog).findByText(/Only what it takes away is in force/)).toBeVisible();
    expect(within(dialog).getByText("Why it is not in force")).toBeVisible();
    // A limit does not go away by waiting.
    expect(within(dialog).queryByRole("button", { name: "Look again" })).toBeNull();
    expect(button("Preview again", within(dialog))).toBeEnabled();
  });

  it("looks again at a change whose rest may still be tried, until it is decided", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    const undecided = {
      ...sample.decisions[0],
      outcome: "restricted",
      result: {
        blockers: [
          {
            code: "undecided",
            message: "the rest of it was not decided",
            remedy: "look again in a minute",
          },
        ],
      },
    };
    const look = `GET /decisions/${sample.DIGESTS.preview}`;
    replies["POST /apply"] = () => Response.json(undecided);
    replies[look] = () => Response.json(undecided);
    await user.click(button("Apply", within(dialog)));
    expect(
      await within(dialog).findByText(/The service may still be trying the rest/),
    ).toBeVisible();
    expect(within(dialog).getByText(/The rest of the change is not decided yet/)).toBeVisible();
    await user.click(button("Look again", within(dialog)));
    expect(await within(dialog).findByText(/^Nothing new at /)).toBeVisible();
    replies[look] = () => Response.json(sample.decisions[0]);
    await user.click(button("Look again", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Applied at revision 12"));
    expect(requests("POST", "/apply")).toHaveLength(1);
  });
});

describe("credentials", () => {
  const SECRET = "provider-key-0001";
  it("takes the whole set, and forgets it as soon as it was sent", async () => {
    const user = userEvent.setup();
    replies["PUT /accounts/sg-lta/credentials"] = () =>
      failure(422, "CONDITIONS_REFUSED", "the key is too short");
    open("?tab=accounts");
    await user.click(await screen.findByRole("button", { name: "Credentials for sg-lta" }));
    const dialog = await screen.findByRole("dialog", { name: "Credentials for sg-lta" });
    const field = within(dialog).getByLabelText(/LTA DataMall AccountKey/);
    expect(field).toHaveAttribute("type", "password");
    await user.type(field, SECRET);
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "own key");
    await user.click(button("Save credentials", within(dialog)));
    expect(await within(dialog).findByText(/the key is too short/)).toBeVisible();
    expect(field).toHaveValue("");
    expect(requests("PUT", "/accounts/sg-lta/credentials")[0]?.body).toEqual({
      values: { api_key: SECRET },
      reason: "own key",
    });
    // Neither the page nor a cache holds what was typed.
    expect(document.body.innerHTML).not.toContain(SECRET);
    const cached = [...client.getQueryCache().getAll(), ...client.getMutationCache().getAll()].map(
      (entry) => JSON.stringify(entry.state),
    );
    expect(cached.join()).not.toContain(SECRET);
  });

  it("asks whether a replacement opens the same account", async () => {
    const user = userEvent.setup();
    open("?tab=accounts");
    await user.click(await screen.findByRole("button", { name: "Credentials for mobilithek" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByText(/A value is held and never shown/)).toHaveLength(2);
    for (const field of within(dialog).getAllByLabelText(/PEM/)) await user.type(field, "pem");
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "renewed");
    expect(button("Save credentials", within(dialog))).toBeDisabled();
    await user.click(within(dialog).getByRole("radio", { name: /same account with the same/ }));
    expect(button("Save credentials", within(dialog))).toBeEnabled();
  });

  it("logs in at the provider and opens only a web address", async () => {
    const user = userEvent.setup();
    replies["POST /accounts/eumetsat/login"] = () =>
      Response.json({
        account: "eumetsat",
        url: "https://login.example.org/authorize",
        login: "sealed",
        expiresAt: "2027-01-01T12:00:00.000Z",
      });
    replies["POST /accounts/eumetsat/login/complete"] = () => Response.json(sample.decisions[0]);
    open("?tab=accounts");
    await user.click(await screen.findByRole("button", { name: "Log in to eumetsat" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(button("Start login", within(dialog)));
    expect(
      await within(dialog).findByRole("link", { name: "Open the login page" }),
    ).toHaveAttribute("href", "https://login.example.org/authorize");
    await user.type(within(dialog).getByLabelText(/Authorization code/), SECRET);
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "fires");
    await user.click(button("Finish login", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Logged in to eumetsat"));
    expect(requests("POST", "/accounts/eumetsat/login/complete")[0]?.body).toEqual({
      login: "sealed",
      answer: SECRET,
      reason: "fires",
    });
  });
});

describe("limits, costs and decisions", () => {
  it("words a range by what is known and sends only the limits that differ", async () => {
    const user = userEvent.setup();
    open("?tab=limits");
    const totals = within(await screen.findByRole("table", { name: "Totals" }));
    expect(totals.getByText("4,320")).toBeVisible();
    expect(totals.getAllByText(/^At least /).length).toBeGreaterThan(0);
    expect(totals.getByText("Unknown")).toBeVisible();
    expect(totals.getAllByText("1 measured, 1 unknown").length).toBeGreaterThan(0);
    expect(
      screen.getByText("fi-digitraffic-events is fetched whole, however small your area is."),
    ).toBeVisible();
    await user.type(screen.getByRole("textbox", { name: "Downloads a day (GB)" }), "50");
    await user.click(button("Review limits"));
    await waitFor(() => expect(requests("POST", "/preview")).toHaveLength(1));
    expect(requests("POST", "/preview")[0]?.body).toEqual({
      change: { capacity: { downloadPerDay: 5e10 } },
    });
  });

  it("names who decided, here and on the host", async () => {
    open("?tab=decisions");
    const table = within(await screen.findByRole("table", { name: "Decisions" }));
    expect(table.getByText("Ada")).toBeVisible();
    expect(table.getByText("operator, on the host")).toBeVisible();
    expect(table.getByText("Only restrictions, at 11")).toBeVisible();
  });

  it("says why the release of an image was not installed", async () => {
    const message = "release 12 does not go with what this instance has";
    replies["GET /decisions"] = () =>
      Response.json([
        {
          ...sample.decisions[0],
          actor: "image:12",
          outcome: "refused",
          result: { blockers: [{ code: "catalogue", feed: "my-feed", message, remedy: "" }] },
        },
      ]);
    open("?tab=decisions", "de");
    expect(await screen.findByText(/^my-feed: Die Version widerspricht einem Feed/)).toBeVisible();
    expect(screen.getByText(message)).toHaveAttribute("lang", "en");
  });
});

describe("access", () => {
  const TABS = ["status", "feeds", "importers", "accounts", "limits", "decisions"];
  it.each(TABS.flatMap((tab) => [["en", tab] as const, ["de", tab] as const]))(
    "names every control in %s on the %s tab and labels its panel",
    async (locale, tab) => {
      const missing = vi.spyOn(console, "error").mockImplementation(() => {});
      open(`?tab=${tab}`, locale);
      await screen.findByRole("tabpanel");
      await waitFor(() => expect(client.isFetching()).toBe(0));
      await act(async () => {});
      const selected = screen.getByRole("tab", { selected: true });
      expect(screen.getByRole("tabpanel")).toHaveAccessibleName();
      expect(selected).toHaveAttribute("aria-controls", screen.getByRole("tabpanel").id);
      for (const role of ["button", "checkbox", "textbox", "combobox", "link", "table"] as const)
        for (const control of screen.queryAllByRole(role)) expect(control).toHaveAccessibleName();
      // A message without a translation, or with a missing argument, is reported here.
      expect(missing.mock.calls.map(([message]) => String(message))).toEqual([]);
      missing.mockRestore();
    },
  );
});
