import type { ConditionsAdministration, ConditionsStatus } from "@openmapx/core/api-contracts";
import * as sample from "@openmapx/core/conditions-administration/testing";
import { de, en } from "@openmapx/i18n";
import { onlineManager, type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  createTestQueryClient,
  fireEvent,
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
/** The name the page gives an attempt, which nobody else uses. */
const NAME: unknown = expect.stringMatching(/^[0-9a-f]{32}$/);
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
const withReason = async (user: ReturnType<typeof userEvent.setup>, confirm: string) => {
  const dialog = within(await screen.findByRole("dialog"));
  await user.type(dialog.getByRole("textbox", { name: /Reason/ }), "why");
  await user.click(dialog.getByRole("button", { name: confirm }));
};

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

function suppliedByPeer(data?: ConditionsStatus["feeds"][number]["data"]) {
  replies["GET "] = () =>
    Response.json({ ...administration, heavy: { ...administration.heavy, state: "off" } });
  replies["GET /status"] = () =>
    Response.json({
      ...sample.status,
      roles: sample.status.roles.slice(0, 1),
      feeds: [
        {
          id: "nl-ndw-flow",
          role: "heavy",
          approved: true,
          adoption: "none",
          blocked: "received",
          accessMode: "bulk",
          data,
        },
      ],
    });
}

describe("status", () => {
  it("compares what was decided with what each process took up", async () => {
    open();
    expect(await screen.findByText("Revision 12")).toBeVisible();
    const processes = within(screen.getByRole("table", { name: "Processes" }));
    expect(processes.getByText("Up to date at 12")).toBeVisible();
    expect(processes.getByText("Still at 11, decided is 12")).toBeVisible();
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
              ? {
                  ...feed,
                  blocked: undefined,
                  data: {
                    lastOutcome: "held",
                    held: { reason: "no_limit", message: "held: needs a database limit" },
                  },
                }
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
    expect(waiting.getByText(/braucht eine Grenze für die Datenbank/)).toBeVisible();
    expect(screen.getByLabelText("6 Feeds brauchen Aufmerksamkeit")).toBeVisible();
  });

  it.each([
    [{ reason: "trial", message: "held: qualification failed" }, /The next one starts by itself/],
    [{ reason: "rollups", message: "held: rollups" }, /catching up, and then the feed goes on/],
    [{ reason: "no_room", message: "held: full" }, /There is no room for its data/],
    [
      { reason: "later", message: "held: for a reason of its own" },
      "held: for a reason of its own",
    ],
    [undefined, /without naming a reason/],
  ])("says what a held feed waits for: %j", async (held, text) => {
    replies["GET /status"] = () =>
      Response.json({
        ...sample.status,
        feeds: [
          {
            ...sample.status.feeds[1],
            approved: true,
            adoption: "taken_up",
            blocked: undefined,
            waiting: undefined,
            data: { lastOutcome: "held", ...(held ? { held } : {}) },
          },
        ],
      });
    open();
    const waiting = within(await screen.findByRole("table", { name: "Feeds that stand still" }));
    expect(waiting.getByText(text)).toBeVisible();
    if (held && held.reason !== "no_room") expect(waiting.queryByText(/no room/)).toBeNull();
  });

  it.each([
    [
      "en",
      {
        table: "Feeds that stand still",
        badge: "1 feed needs attention",
        overdue: "The service is behind with past readings",
        summaries: /^Hourly summaries were due 3 hours ago/,
        denied: /An administrator denied this feed/,
        trial: /The next one starts by itself/,
        interval: /may not be asked again yet\. It goes on by itself/,
        details: "Details from the service (English)",
      },
    ],
    [
      "de",
      {
        table: "Stillstehende Feeds",
        badge: "1 Feed braucht Aufmerksamkeit",
        overdue: "Der Dienst ist mit früheren Messwerten im Rückstand",
        summaries: /^Stündliche Zusammenfassungen waren vor 3 Stunden/,
        denied: /Ein Administrator hat diesen Feed gesperrt/,
        trial: /Der nächste beginnt von selbst/,
        interval: /noch nicht wieder abgefragt werden\. Es geht von selbst weiter/,
        details: "Einzelheiten vom Dienst (Englisch)",
      },
    ],
  ] as const)(
    "tells in %s what passes by itself from what waits for somebody",
    async (locale, text) => {
      const user = userEvent.setup();
      replies["GET /status"] = () => Response.json(sample.troubled(Date.now()).status);
      open("", locale);
      const waiting = within(await screen.findByRole("table", { name: text.table }));
      // Only the limit needs a decision. What passes, and what was decided here, follows it.
      expect(screen.getByLabelText(text.badge)).toBeVisible();
      const [, first, ...others] = waiting.getAllByRole("row");
      expect(first).toHaveTextContent("nl-ndw-flow");
      expect(others).toHaveLength(3);
      for (const said of [text.denied, text.trial, text.interval])
        expect(waiting.getByText(said)).toBeVisible();
      expect(screen.getByText(text.overdue)).toBeVisible();
      expect(screen.getByText(text.summaries)).toBeVisible();
      const words = waiting.getByText(/its last 2 trials ended/);
      expect(words).toHaveAttribute("lang", "en");
      expect(words).not.toBeVisible();
      const row = within(waiting.getByRole("row", { name: /de-bw-mobidata-parking/ }));
      await user.click(row.getByText(text.details));
      expect(words).toBeVisible();
    },
  );

  it("shows why an unused feed is not polled", async () => {
    const unused = "a peer grant alone does not start collection";
    replies["GET /status"] = () =>
      Response.json({
        ...sample.status,
        feeds: [{ ...sample.status.feeds[1], blocked: "unused", unused }],
      });
    open("", "de");
    const waiting = within(await screen.findByRole("table", { name: "Stillstehende Feeds" }));
    expect(waiting.getByText("Liefert nichts Ausgewähltes")).toBeVisible();
    expect(waiting.getByText(unused)).toHaveAttribute("lang", "en");
  });

  it("shows peer supply without asking for a local process or claiming local freshness", async () => {
    suppliedByPeer();
    open();
    const waiting = within(await screen.findByRole("table", { name: "Feeds that stand still" }));
    expect(waiting.getByText("Supplied by a peer")).toBeVisible();
    expect(screen.queryByLabelText(/needs attention/)).toBeNull();
    expect(screen.queryByText(/assigned to the second process/)).toBeNull();
    const data = within(screen.getByRole("table", { name: "Data of the selected feeds" }));
    expect(data.getByText("No local polling")).toBeVisible();
    expect(data.getByText("Unknown")).toBeVisible();
    expect(screen.getByText("1 unknown")).toBeVisible();
  });

  it("keeps the previous poll without using it to date the peer’s data", async () => {
    suppliedByPeer({ lastOutcome: "changed", freshUntil: "2099-12-01T10:00:00.000Z" });
    open();
    const data = within(await screen.findByRole("table", { name: "Data of the selected feeds" }));
    expect(data.getByText("New data")).toBeVisible();
    expect(data.getByText("Unknown")).toBeVisible();
    expect(screen.getByText("1 unknown")).toBeVisible();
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
    expect(screen.getByText(/from a setup export of 12\/20\/2026/)).toBeVisible();
    expect(screen.getByText(/that nothing of the earlier installation still runs/)).toBeVisible();
    expect(screen.getByText(/that every later denial, revoked credential/)).toBeVisible();
    expect(
      screen.getByText(
        (_text, element) =>
          element?.tagName === "CODE" &&
          /instance\.js setup resume --previous-stopped --restrictions-current/.test(
            element.textContent ?? "",
          ),
      ),
    ).toBeVisible();
    expect(screen.getByText("Log in to eumetsat")).toBeVisible();
    expect(screen.getByText("the restored instance is not resumed")).toHaveAttribute("lang", "en");
    expect(screen.getByText("hourly speeds")).toBeVisible();
  });

  it("names blocked partners among what has to be repeated, in German as well", async () => {
    replies["GET /status"] = () => Response.json({ ...sample.status, recovery: sample.recovery });
    open("", "de");
    expect(
      await screen.findByText(/alle späteren Sperrungen, .*, Löschungen und Partnersperren/),
    ).toBeVisible();
  });

  it("keeps apart what is taken up, what is fetched right now and how current the data is", async () => {
    replies["GET /status"] = () =>
      Response.json({
        ...sample.status,
        feeds: sample.status.feeds.map((feed) =>
          feed.id === "sg-lta-events" ? { ...feed, adoption: "behind", data: {} } : feed,
        ),
      });
    open();
    const row = (label: string) => screen.getByText(label, { selector: "dt" }).nextSibling;
    await screen.findByText("Revision 12");
    expect(row("Taken up")).toHaveTextContent(
      /^2 taken up, 1 still with earlier settings, 1 not accepted by the process, 2 not to be polled$/,
    );
    // Between two polls nothing is fetched, which says nothing of the other two.
    expect(row("Being fetched now")).toHaveTextContent(/^1 feed$/);
    expect(row("Data")).toHaveTextContent(
      /^1 current, 1 out of date, 2 not fetched yet, 1 on demand, 1 unknown$/,
    );
  });

  it("lists a feed whose process is gone, although it is approved", async () => {
    const [first] = sample.status.feeds;
    replies["GET /status"] = () =>
      Response.json({
        ...sample.status,
        feeds: [{ ...first, adoption: "absent", running: undefined }],
      });
    open();
    const waiting = within(await screen.findByRole("table", { name: "Feeds that stand still" }));
    expect(waiting.getByText("The process that polls it is not running.")).toBeVisible();
    expect(screen.getByLabelText("1 feed needs attention")).toBeVisible();
  });

  it("says that a setup export is missing or outdated, and what to run on the host", async () => {
    open();
    expect(await screen.findByText("The setup export is outdated")).toBeVisible();
    expect(screen.getByText(/from revision 9. Later decisions are missing/)).toBeVisible();
    cleanup();
    client.clear();
    replies["GET /status"] = () => Response.json({ ...sample.status, setup: undefined });
    open();
    const alert = (await screen.findByText("There is no setup export")).closest('[role="alert"]');
    expect(alert).toHaveTextContent("instance.js setup export --out /tmp/setup --recovery-key");
    expect(alert).toHaveTextContent("The container is openmapx-ingest.");
    expect(alert).toHaveTextContent("How to do this on the host");
    cleanup();
    client.clear();
    replies["GET /status"] = () =>
      Response.json({ ...sample.status, setup: { ...sample.status.setup, current: true } });
    open();
    expect(await screen.findByText(/^Replay from .*\. Revision matches\./)).toBeVisible();
    expect(screen.queryByText(/setup export is outdated/)).toBeNull();
  });

  it("tells a restored database backup from a restored export", async () => {
    replies["GET /status"] = () =>
      Response.json({ ...sample.status, recovery: { ...sample.recovery, origin: "database" } });
    open();
    expect(await screen.findByText(/from a database backup of 12\/20\/2026/)).toBeVisible();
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

  it("identifies a peer-supplied feed without advertising a local poller or cadence", async () => {
    const user = userEvent.setup();
    suppliedByPeer();
    const feed = { ...sample.feedDetail("nl-ndw-flow"), state: "received", blocked: "received" };
    replies["GET /feeds"] = () => Response.json([feed]);
    replies["GET /feeds/nl-ndw-flow"] = () => Response.json(feed);
    open("?tab=feeds&filter=stopped", "de");
    const row = await screen.findByRole("row", { name: /Von einem Partner geliefert/ });
    expect(row).toHaveTextContent("kein lokaler Abruf");
    expect(row).not.toHaveTextContent(/Zweiter Prozess|Intervall/);
    expect(screen.queryByText(/Einige Feeds sind dem zweiten Prozess/)).toBeNull();
    await user.click(within(row).getByRole("button"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Von einem Partner geliefert")).toBeVisible();
    expect(dialog.getByText("Kein lokaler Abruf")).toBeVisible();
    expect(dialog.getByRole("combobox", { name: "Prozess für den lokalen Abruf" })).toBeVisible();
  });

  it("keeps a peer-supplied feed that still needs a review in the attention filter", async () => {
    const feed = { ...sample.feedDetail("nl-ndw-events"), blocked: "received" };
    replies["GET /feeds"] = () => Response.json([feed]);
    open("?tab=feeds&filter=attention");
    const row = await screen.findByRole("row", { name: /Needs a review/ });
    expect(row).toHaveTextContent("Supplied by a peer");
    expect(row).not.toHaveTextContent("Primary process");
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

  it.each([
    [
      "en",
      "Show times",
      [
        /^Readings may be missing for about 45 min\. What is stored lapses in 12 minutes, and the publisher can be asked again in 57 minutes/,
        /may not ask the publisher for everything at once\. It can ask for the last part in 57 minutes/,
        /counts as out of date for 45 min/,
      ],
      /^Places and events/,
      "in 38 minutes",
    ],
    [
      "de",
      "Zeiten anzeigen",
      [
        /^Messwerte können etwa 45 Min\. lang fehlen\. Was gespeichert ist, läuft in 12 Minuten ab, und der Herausgeber kann erst in 57 Minuten/,
        /nicht alles sofort abrufen\. Den letzten Teil kann er in 57 Minuten anfragen/,
        /45 Min\. lang als veraltet/,
      ],
      /^Orte und Ereignisse/,
      "in 38 Minuten",
    ],
  ] as const)(
    "says in %s where a change leaves a gap, and gives the times only to who asks",
    async (locale, times, said, records, next) => {
      const user = userEvent.setup();
      const { preview } = sample.troubled(Date.now());
      replies["POST /preview"] = () => Response.json(preview);
      open("?tab=feeds&source=fi-fintraffic-flow", locale);
      await user.click(
        await screen.findByRole("button", { name: /^(Review change|Änderung prüfen)$/ }),
      );
      const review = within(await screen.findByRole("dialog", { name: /^(Change|.*ändern)/ }));
      for (const text of said) expect(await review.findByText(text)).toBeVisible();
      const table = review.getByRole("table", { name: times, hidden: true });
      expect(table).not.toBeVisible();
      await user.click(review.getByText(times));
      expect(table).toBeVisible();
      const row = within(within(table).getByRole("row", { name: records }));
      expect(row.getByText((words) => words.startsWith(next))).toBeVisible();
      expect(row.getByText("sites")).toBeVisible();
    },
  );

  it.each([
    ["approved", false, "What is stored stays valid until the publisher can be asked again."],
    ["approved", true, /Part of what is stored has lapsed already/],
    ["paused", false, /While the feed stands still, nothing renews/],
  ] as const)(
    "is calm where a change leaves no gap: %s, lapsed %s",
    async (state, expired, text) => {
      const user = userEvent.setup();
      const coverage = [
        { part: "records", endpoint: "main", until: "2027-01-01T16:30:00Z", expired },
      ];
      replies["POST /preview"] = () =>
        Response.json({
          ...sample.preview,
          feeds: [{ ...sample.preview.feeds[0], state, coverage }],
        });
      const review = within(await reviewFeed(user));
      expect(await review.findByText(text)).toBeVisible();
      expect(review.queryByText(/may be missing/)).toBeNull();
    },
  );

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
    expect(within(dialog).getByText("Licence: CC-BY-4.0 → CC0-1.0")).toBeVisible();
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
    expect(dialog.getByText("No, its process cannot take it up")).toBeVisible();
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
    expect(interval).toHaveAccessibleDescription(/Empty keeps the feed’s own interval \(5 min\)/);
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
      request: NAME,
    });
    replies["POST /pause"] = () => Response.json(sample.decisions[0]);
    await user.click(button("Pause", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("1 feed paused"));
  });

  it("resumes a feed as it was listed, and not one that was stopped again since", async () => {
    const user = userEvent.setup();
    open("?tab=feeds");
    await user.type(await screen.findByRole("textbox", { name: "Search feeds" }), "fintraffic");
    await user.click(await screen.findByRole("checkbox", { name: /^Select Fintraffic/ }));
    await user.click(button("Resume (1)"));
    const dialog = await screen.findByRole("dialog", { name: "Resume (1)" });
    // Somebody else resumes and pauses it again before the reason is written.
    replies["GET /feeds"] = () =>
      Response.json(
        sample.feeds.map((feed) =>
          feed.id === "fi-fintraffic-flow" ? { ...feed, version: "1.5" } : feed,
        ),
      );
    await act(() => client.invalidateQueries());
    replies["POST /resume"] = () => failure(409, "CONDITIONS_STALE");
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "roadworks over");
    await user.click(button("Resume", within(dialog)));
    expect(requests("POST", "/resume")[0]?.body).toEqual({
      feeds: [{ id: "fi-fintraffic-flow", version: "1.3" }],
      reason: "roadworks over",
      request: NAME,
    });
    expect(
      await within(dialog).findByText(/Something else was decided meanwhile, so nothing/),
    ).toBeVisible();
  });
});

/** What the service answers once it knows what became of the attempt sent to `method path`. */
const attempted = (method: string, path: string) =>
  `GET /attempts/${(requests(method, path)[0]?.body as { request: string }).request}`;

describe("one feed and its publisher", () => {
  const openFeed = async (id: string, locale: "en" | "de" = "en") => {
    open(`?tab=feeds&source=${id}`, locale);
    return within(await screen.findByRole("dialog"));
  };

  it("names each address by itself, and the sources left out for their licence", async () => {
    const user = userEvent.setup();
    const { endpoints } = sample.troubled(Date.now());
    replies["GET /feeds/fi-digitraffic-events/endpoints"] = () =>
      Response.json(endpoints["de-bw-mobidata-parking"]);
    const dialog = await openFeed("fi-digitraffic-events");
    await user.click(await dialog.findByText("Publisher addresses: 3, of which 1 is out of date"));
    const table = within(dialog.getByRole("table", { name: "Publisher addresses" }));
    expect(table.getByRole("row", { name: /^main 45 minutes ago/ })).toHaveTextContent(
      /Lapsed 25 minutes ago.*With the next poll/,
    );
    expect(table.getByRole("row", { name: /^spots/ })).toHaveTextContent(/in 16 minutes/);
    expect(table.getByRole("row", { name: /^sources/ })).toHaveTextContent(
      /No deadline of its own/,
    );

    expect(dialog.getByText("3 sources are left out because of the licence")).toBeVisible();
    await user.click(dialog.getByText("Show sources and licences"));
    const sources = within(dialog.getByRole("list", { name: "Show sources and licences" }));
    expect(
      sources.getByText("toll_collect: Nutzungsbedingungen der Toll Collect GmbH"),
    ).toBeVisible();
    expect(
      sources.getByText("parkhaus_am_markt: not in the publisher’s list of sources"),
    ).toBeVisible();
    expect(sources.getByText("stadt_beispielhausen: no licence stated")).toBeVisible();
  });

  const waits = "Waits until the feed goes on";
  const held = (reason: string) => ({
    blocked: undefined,
    data: { lastOutcome: "held", held: { reason, message: "why" } },
  });
  it.each([
    ["goes on", {}, "With the next poll", /^in 12 minutes/],
    ["is stopped by a limit", held("budget"), waits, waits],
    ["is denied", { approved: false, denied: true }, waits, waits],
    ["is paused", { blocked: "paused" }, waits, waits],
    // What its interval allows still says when such a feed goes on.
    ["waits for its publisher", held("interval"), waits, /^in 12 minutes/],
  ] as const)(
    "says when an address is asked again while the feed %s",
    async (_how, over, due, later) => {
      const user = userEvent.setup();
      const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
      replies["GET /status"] = () =>
        Response.json({ ...sample.status, feeds: [{ ...sample.status.feeds[0], ...over }] });
      replies["GET /feeds/fi-digitraffic-events/endpoints"] = () =>
        Response.json({
          endpoints: [
            { endpoint: "main", nextRequestAt: at(-5) },
            { endpoint: "sites", nextRequestAt: at(12) },
          ],
          leftOut: [],
        });
      const dialog = await openFeed("fi-digitraffic-events");
      await user.click(await dialog.findByText(/^Publisher addresses/));
      const row = (name: RegExp) => within(dialog.getByRole("row", { name }));
      expect(row(/^main/).getByText(due)).toBeVisible();
      expect(row(/^sites/).getByText(later)).toBeVisible();
    },
  );

  it("does without the addresses where the service tells its readers nothing", async () => {
    replies["GET /feeds/fi-digitraffic-events/endpoints"] = () =>
      failure(502, "CONDITIONS_UNREACHABLE");
    const dialog = await openFeed("fi-digitraffic-events");
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(dialog.getByText("Operator")).toBeVisible();
    expect(dialog.queryByText("Publisher addresses")).toBeNull();
    expect(dialog.queryByRole("alert")).toBeNull();
  });

  it("explains a feed that a limit stopped, with the amounts", async () => {
    const { status, capacity } = sample.troubled(Date.now());
    replies["GET /status"] = () => Response.json(status);
    replies["GET /costs"] = () => Response.json({ capacity });
    const dialog = await openFeed("nl-ndw-flow", "de");
    expect(await dialog.findByText(/das sind 700 MB zu viel/)).toBeVisible();
    // The general text would only repeat it.
    expect(dialog.queryByText(/Eine Tagesgrenze ist ausgeschöpft/)).toBeNull();
  });

  it("says once when a trial is repeated, with how often it came to nothing", async () => {
    const { status, capacity } = sample.troubled(Date.now());
    replies["GET /status"] = () => Response.json(status);
    replies["GET /costs"] = () => Response.json({ capacity });
    replies["GET /feeds/de-bw-mobidata-parking"] = () =>
      Response.json({ ...sample.feedDetail("nl-ndw-flow"), id: "de-bw-mobidata-parking" });
    const dialog = await openFeed("de-bw-mobidata-parking");
    expect(await dialog.findByText(/^Next trial: in 24 minutes \(/)).toHaveTextContent(
      "2 trials in a row had no result.",
    );
    expect(dialog.queryByText("Trial without a result")).toBeNull();
  });

  it("says of a denied feed that an administrator did it, in the list as well", async () => {
    replies["GET /status"] = () => Response.json(sample.troubled(Date.now()).status);
    const dialog = await openFeed("nl-ndw-events");
    expect(await dialog.findByText(/An administrator denied this feed/)).toBeVisible();
    expect(screen.getAllByText("Denied").length).toBeGreaterThan(1);
  });

  it("leaves a setting alone that only a newer service knows", async () => {
    const feed = sample.feedDetail("nl-ndw-flow");
    replies["GET /feeds/nl-ndw-flow"] = () =>
      Response.json({
        ...feed,
        settings: { ...feed?.settings, options: { uses: ["display", sample.NEWER] } },
      });
    const dialog = await openFeed("nl-ndw-flow");
    expect(
      await dialog.findByText(/a setting that this OpenMapX version does not know/),
    ).toBeVisible();
    expect(button("Review change", dialog)).toBeDisabled();
  });
});

describe("a service newer than this release", () => {
  const newer = <T,>(answer: T, name: Parameters<typeof sample.newer>[1]) =>
    sample.newer(answer, name, ["Decision.outcome"]);
  beforeEach(() => {
    const { status, capacity, preview } = sample.troubled(Date.now());
    const all = { ...status, recovery: sample.recovery };
    const older = sample.status.feeds.map((feed) => ({ ...feed, id: `${feed.id}-2` }));
    const release = {
      ...sample.releasePreview,
      feeds: [...preview.feeds, ...sample.preview.feeds],
    };
    replies["GET /status"] = () =>
      Response.json(newer({ ...all, feeds: [...all.feeds, ...older] }, "InstanceStatus"));
    replies["GET /costs"] = () => Response.json(newer({ capacity }, "Costs"));
    replies["GET /accounts"] = () =>
      Response.json(sample.accounts.map((entry) => newer(entry, "Account")));
    replies["GET /feeds"] = () =>
      Response.json(sample.feeds.map((entry) => newer(entry, "FeedView")));
    replies["GET /decisions"] = () =>
      Response.json(
        sample.decisions.map((entry) =>
          newer({ ...entry, result: { ...entry.result, blockers: sample.blockers } }, "Decision"),
        ),
      );
    replies["GET /feeds/nl-ndw-flow"] = () =>
      Response.json(newer(sample.feedDetail("nl-ndw-flow"), "FeedDetail"));
    replies["POST /preview"] = () =>
      Response.json(newer({ ...release, capacity, blockers: sample.blockers }, "ChangePreview"));
  });

  it.each(
    ["en", "de"].flatMap((locale) =>
      [
        "status",
        "feeds",
        "feeds&source=nl-ndw-flow",
        "importers",
        "accounts",
        "limits",
        "decisions",
      ].map((tab) => [locale as "en" | "de", tab] as const),
    ),
  )("keeps the page readable in %s on %s, and shows no code", async (locale, tab) => {
    const missing = vi.spyOn(console, "error").mockImplementation(() => {});
    open(`?tab=${tab}`, locale);
    await screen.findAllByRole("tabpanel", { hidden: true });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await act(async () => {});
    expect(
      client
        .getQueryCache()
        .getAll()
        .filter(({ state }) => state.status === "error")
        .map(({ queryKey }) => queryKey[3]),
    ).toEqual(tab.includes("source") ? ["endpoints"] : []);
    expect(document.body).not.toHaveTextContent(sample.NEWER);
    // Emotion's advice for a server is none of the page's messages.
    const said = missing.mock.calls.map(([message]) => String(message));
    expect(said.filter((message) => !message.includes(":first-child"))).toEqual([]);
    missing.mockRestore();
  });

  it.each(["en", "de"] as const)("keeps a review readable in %s", async (locale) => {
    const user = userEvent.setup();
    open("?tab=importers", locale);
    await user.click(
      await screen.findByRole("button", { name: /^(Review installation|Installation prüfen)$/ }),
    );
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findAllByText(/^(Something else stands|Etwas anderes steht)/);
    expect(dialog).not.toHaveTextContent(sample.NEWER);
  });

  it("does not hand back a configuration it cannot read whole", async () => {
    const user = userEvent.setup();
    replies["GET /presets/regional"] = () =>
      Response.json({ ...configuration, feeds: { a: { role: sample.NEWER } } });
    open("?tab=limits");
    await user.click(await screen.findByRole("button", { name: "Review preset" }));
    expect(
      await screen.findByText(/a setting that this OpenMapX version does not know/),
    ).toBeVisible();
    expect(requests("POST", "/preview")).toHaveLength(0);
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
          request: NAME,
        },
      }),
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("requires consent to the listed costs separately from feed terms", async () => {
    const user = userEvent.setup();
    const uncertain = [
      "nobody can tell yet what nl-ndw-events will write and keep here, and it is a lot of data",
      "downloads may come to 600 of 500 bytes",
    ];
    const capacity = {
      ...sample.capacity,
      feeds: sample.capacity.feeds.map((feed) => ({ ...feed, large: feed.id === "nl-ndw-events" })),
      uncertain,
    };
    replies["POST /preview"] = () => Response.json({ ...sample.preview, capacity });
    const dialog = await reviewFeed(user);
    const review = within(dialog);
    await accept(user, dialog);
    const apply = button("Apply", review);
    expect(apply).toBeDisabled();
    for (const reason of uncertain) expect(review.getByText(reason)).toHaveAttribute("lang", "en");
    const row = review.getByRole("row", { name: /nl-ndw-events.*High data volume/ });
    expect(row).toBeVisible();
    const consent = review.getByRole("checkbox", { name: /I accept the risk/ });
    expect(consent).not.toBeChecked();
    expect(consent).toHaveAccessibleDescription(/downloads may come to 600 of 500 bytes/);
    await user.click(consent);
    expect(apply).toBeEnabled();
    await user.click(consent);
    expect(apply).toBeDisabled();
    expect(requests("POST", "/apply")).toHaveLength(0);
    await user.click(consent);
    await user.click(apply);
    await waitFor(() => expect(requests("POST", "/apply")).toHaveLength(1));
    expect(requests("POST", "/apply")[0]?.body).toEqual({
      change: { feeds: { "nl-ndw-events": {} } },
      expected: { revision: 12, digest: sample.DIGESTS.preview },
      uncertainCost: true,
      reason: "roadworks",
      request: NAME,
    });
  });

  it("names the servers credentials go to, and asks before they go to a new one", async () => {
    const user = userEvent.setup();
    const [approved] = sample.preview.feeds;
    const sends = [
      {
        account: "mobilithek",
        hosts: ["proxy.example", "mobilithek.info"],
        elsewhere: ["proxy.example"],
      },
      { account: "own-feed", hosts: ["proxy.example"] },
    ];
    replies["POST /preview"] = () =>
      Response.json({ ...sample.preview, feeds: [{ ...approved, sends }] });
    const dialog = await reviewFeed(user);
    const review = within(dialog);
    expect(
      await review.findByText("mobilithek: proxy.example, mobilithek.info"),
    ).toBeInTheDocument();
    await accept(user, dialog);
    const apply = button("Apply", review);
    expect(apply).toBeDisabled();
    const consent = review.getByRole("checkbox", { name: /I trust these servers/ });
    expect(consent).not.toBeChecked();
    expect(consent).toHaveAccessibleDescription(/mobilithek to proxy\.example/);
    await user.click(consent);
    await user.click(apply);
    await waitFor(() => expect(requests("POST", "/apply")).toHaveLength(1));
    expect(requests("POST", "/apply")[0]?.body).toMatchObject({
      credentialHosts: { mobilithek: ["proxy.example"] },
    });
  });

  it("shows an installed release without inventing an image to install", async () => {
    replies["GET /status"] = () => Response.json({ ...sample.status, image: undefined });
    open("?tab=importers");
    const table = await screen.findByRole("table", { name: /Importer releases/ });
    const row = within(table).getByRole("row", { name: /In the running image/ });
    expect(within(row).queryByRole("button")).toBeNull();
    const release = sample.status.release;
    if (!release) throw new Error("expected an installed release in the fixture");
    expect(within(table).getByText(release.digest.slice(0, 12))).toBeVisible();
  });

  it("shows a cost refusal and asks before retrying with newly uncertain costs", async () => {
    const user = userEvent.setup();
    // Capacity is measured again at apply time and is not part of the digest.
    replies["POST /preview"] = () => Response.json(sample.releasePreview);
    const message = "database writes may exceed the limit";
    replies["POST /apply"] = () =>
      Response.json({
        ...sample.decisions[0],
        outcome: "refused",
        revision: undefined,
        result: { blockers: [{ code: "uncertain_cost", message, remedy: "select fewer feeds" }] },
      });
    open("?tab=importers");
    await user.click(await screen.findByRole("button", { name: "Review installation" }));
    const review = within(await screen.findByRole("dialog"));
    await user.click(await review.findByRole("checkbox", { name: /I trust OpenConditions/ }));
    await user.type(review.getByRole("textbox", { name: /Reason/ }), "update");
    await user.click(button("Apply", review));
    expect(await review.findByText(/The uncertain costs were not accepted/)).toBeVisible();
    expect(requests("POST", "/apply")[0]?.body).not.toHaveProperty("uncertainCost");
    expect(review.getByText(message)).toHaveAttribute("lang", "en");
    expect(review.getByText("select fewer feeds")).toBeVisible();
    replies["POST /preview"] = () =>
      Response.json({
        ...sample.releasePreview,
        capacity: { ...sample.capacity, uncertain: [message] },
      });
    await user.click(button("Preview again", review));
    expect(await review.findByRole("checkbox", { name: /I accept the risk/ })).not.toBeChecked();
    expect(review.getByText(message)).toBeVisible();
    await user.click(review.getByRole("checkbox", { name: /I trust OpenConditions/ }));
    expect(button("Apply", review)).toBeDisabled();
    expect(requests("POST", "/apply")).toHaveLength(1);
  });

  it("shows a committed withdrawal and failed staging together", async () => {
    const user = userEvent.setup();
    replies["POST /release/check"] = () =>
      Response.json({
        publisher: "OpenConditions",
        currentUntil: "2027-02-01T00:00:00.000Z",
        offered: [],
        decision: { id: 12, revision: 12 },
        stagingFailure: "invalid_content",
        withdrawn: [sample.DIGESTS.staged],
        blocked: ["nl-ndw-events"],
      });
    open("?tab=importers");
    await user.click(await screen.findByRole("button", { name: "Check for updates" }));
    await withReason(user, "Check for updates");
    expect(await screen.findByText(/Withdrawal in force at revision 12/)).toBeVisible();
    expect(screen.getByText(/The release content was invalid/)).toBeVisible();
    expect(screen.getByText(/Stopped.*nl-ndw-events/)).toBeVisible();
    expect(screen.queryByText(/Nothing new/)).toBeNull();
  });

  it("requires a deliberate review of an older staged release", async () => {
    const user = userEvent.setup();
    replies["GET /status"] = () =>
      Response.json({ ...sample.status, staged: { ...sample.status.staged, sequence: 10 } });
    open("?tab=importers");
    await user.click(await screen.findByRole("button", { name: "Review downgrade" }));
    await waitFor(() => expect(requests("POST", "/preview")).toHaveLength(1));
    expect(requests("POST", "/preview")[0]?.body).toEqual({
      change: { release: { digest: sample.DIGESTS.staged, downgrade: true } },
    });
    expect(requests("POST", "/apply")).toHaveLength(0);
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
    expect(headings.slice(0, 4)).toEqual([
      "What is stored",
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

  it("explains a switch to a peer in the preview before applying", async () => {
    const user = userEvent.setup();
    replies["POST /preview"] = () =>
      Response.json({
        ...sample.preview,
        feeds: sample.preview.feeds.map((feed) => ({ ...feed, state: "received" })),
        restricts: [{ id: "nl-ndw-events", why: "received", what: "it is received" }],
      });
    const review = within(await reviewFeed(user));
    expect(await review.findByText(/A peer supplies this feed/)).toBeVisible();
    expect(review.getByText("Supplied by a peer")).toBeVisible();
  });

  it("shows every stored value before and after, whatever asked for the change", async () => {
    const user = userEvent.setup();
    replies["POST /preview"] = () =>
      Response.json({
        ...sample.preview,
        change: { capacity: { databaseBytes: 333e9 } },
        feeds: [],
        differences: [
          { part: "limit", setting: "databaseBytes", was: 2e11, now: 333_250_000_001 },
          { part: "limit", setting: "area", now: [4.7, 52.2, 5.1, 52.5] },
          { part: "feed", feed: "nl-ndw-flow", setting: "options.outputs", now: ["speeds"] },
          { part: "feed", feed: "nl-ndw-flow", setting: "cadence.main", was: 100 },
          { part: "feed", feed: "nl-ndw-flow", setting: "role", now: "heavy" },
          { part: "feed", feed: "nl-ndw-flow", setting: "options.later", now: { depth: 2 } },
          { part: "definition", feed: "my-feed", now: { license: "CC0-1.0", cadenceSec: 60 } },
        ],
      });
    open("?tab=limits");
    await user.type(await screen.findByRole("textbox", { name: "Downloads a day (GB)" }), "5");
    await user.click(button("Review limits"));
    const stored = within(await screen.findByRole("table", { name: "What is stored" }));
    const rows = stored
      .getAllByRole("row")
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      );
    expect(rows).toEqual([
      // Not rounded: this is what will be stored.
      ["Limits", "Database size", "200 GB", "333.250000001 GB"],
      ["Limits", "Area you need", "No area", "West 4.7, south 52.2, east 5.1, north 52.5"],
      ["nl-ndw-flow", "Keep", "Everything", "Speeds and levels of service"],
      ["nl-ndw-flow", "Time between requests (main)", "100 sec", "The feed’s own"],
      ["nl-ndw-flow", "Polled by", "Primary process", "Second process"],
      // One this page does not know is shown all the same.
      ["nl-ndw-flow", "later", "Not set", "depth: 2"],
      ["my-feed", "Definition", "None", expect.stringContaining('"license": "CC0-1.0"')],
    ]);
  });

  it("says so when nothing changes, by the service's word", async () => {
    const user = userEvent.setup();
    replies["POST /preview"] = () =>
      Response.json({ ...sample.preview, feeds: [], differences: [], unchanged: true });
    const dialog = await reviewFeed(user);
    expect(await within(dialog).findByText(/This changes nothing/)).toBeVisible();
    expect(within(dialog).queryByRole("textbox", { name: /Reason/ })).toBeNull();
    expect(button("Apply", within(dialog))).toBeDisabled();
  });

  it("applies the deselection of a feed that was never approved", async () => {
    const user = userEvent.setup();
    replies["POST /preview"] = () =>
      Response.json({
        ...sample.preview,
        feeds: [],
        differences: [
          { part: "feed", feed: "nl-ndw-events", setting: "selected", was: true, now: false },
        ],
      });
    open("?tab=feeds");
    await user.type(await screen.findByRole("textbox", { name: "Search feeds" }), "ndw events");
    await user.click(await screen.findByRole("checkbox", { name: "Select NDW (Netherlands)" }));
    await user.click(button("Deselect (1)"));
    const dialog = await screen.findByRole("dialog", { name: "Deselect feeds" });
    const stored = within(await within(dialog).findByRole("table", { name: "What is stored" }));
    expect(stored.getByRole("row", { name: "nl-ndw-events Selected yes no" })).toBeVisible();
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "not needed");
    await user.click(button("Apply", within(dialog)));
    await waitFor(() => expect(requests("POST", "/apply")).toHaveLength(1));
    expect(requests("POST", "/apply")[0]?.body).toMatchObject({
      change: { feeds: { "nl-ndw-events": null } },
    });
  });

  it("keeps an imported file as it is when stored records are to be shown again", async () => {
    const user = userEvent.setup();
    const held = { uses: ["display", "retain"], shareAlike: true, reason: "terms" };
    const [approved] = sample.preview.feeds;
    // The same digest can come with different cost estimates on a fresh preview.
    let estimate = "storage is unknown";
    replies["POST /preview"] = ({ retained }: { retained?: string[] }) =>
      Response.json({
        ...sample.preview,
        capacity: { ...sample.capacity, uncertain: [estimate] },
        feeds: [
          {
            ...approved,
            held,
            ...(retained
              ? {
                  actions: ["approve"],
                  review: "terms+retained",
                  retained: {
                    kept: {
                      features: 1,
                      situations: 1204,
                      offers: 0,
                      readings: 0,
                      rawFiles: 31,
                      fused: 7,
                    },
                    before: { read: 12, share: 0, copy: 0 },
                    after: { read: 1205, share: 24, copy: 6 },
                  },
                }
              : { actions: ["wait"], review: undefined, changes: [] }),
          },
          { ...approved, id: "fi-fintraffic-flow", actions: ["pause"], held },
        ],
      });
    open("?tab=limits");
    const file = { ...configuration, feeds: { "nl-ndw-events": {}, "fi-fintraffic-flow": {} } };
    await user.upload(
      await screen.findByLabelText("Review a file", { selector: "input" }),
      new File([JSON.stringify(file)], "selection.json", { type: "application/json" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Apply selection.json" });
    const restore = await within(dialog).findByRole("checkbox", {
      name: /My evidence covers the stored records/,
    });
    // Only an approval can cover what is stored: the paused feed has no such question.
    expect(within(dialog).getAllByText(/^Held back for stored records/)).toHaveLength(2);
    expect(
      within(dialog).getAllByText(/display, storage, use without share-alike/)[0],
    ).toBeVisible();
    expect(requests("GET", "/feeds/nl-ndw-events")).toHaveLength(0);
    expect(requests("GET", "/feeds/fi-fintraffic-flow")).toHaveLength(0);
    const consent = () => within(dialog).getByRole("checkbox", { name: /I accept the risk/ });
    await user.type(within(dialog).getByRole("textbox", { name: /Reason/ }), "policy");
    await user.click(consent());
    expect(button("Apply", within(dialog))).toBeEnabled();
    estimate = "downloads may exceed the limit";
    // The old answer stays visible while offline, but must never authorize the new body.
    const online = onlineManager.isOnline();
    try {
      onlineManager.setOnline(false);
      await user.click(restore);
      expect(consent()).not.toBeChecked();
      expect(button("Apply", within(dialog))).toBeDisabled();
    } finally {
      onlineManager.setOnline(online);
    }
    await waitFor(() => expect(requests("POST", "/preview")).toHaveLength(2));
    const expected = { configuration: file, retained: ["nl-ndw-events"] };
    expect(requests("POST", "/preview").map(({ body }) => body)).toEqual([
      { configuration: file },
      expected,
    ]);
    expect(await within(dialog).findByText(estimate)).toBeVisible();
    expect(await within(dialog).findByText(/^Stored: 1 places, 1,204 events/)).toBeVisible();
    expect(within(dialog).getByText(/Operator reads: 12 to 1,205/)).toBeVisible();
    expect(within(dialog).getByText(/Public reads: 0 to 24/)).toBeVisible();
    expect(within(dialog).getByText(/Archive and federation copies: 0 to 6/)).toBeVisible();
    expect(within(dialog).getByText(/Peer delivery is unknown/)).toBeVisible();
    expect(consent()).not.toBeChecked();
    await accept(user, dialog);
    expect(button("Apply", within(dialog))).toBeDisabled();
    await user.click(consent());
    await user.click(button("Apply", within(dialog)));
    await waitFor(() => expect(requests("POST", "/apply")).toHaveLength(1));
    expect(requests("POST", "/apply")[0]?.body).toMatchObject({ ...expected, uncertainCost: true });
  });

  it("names the credentials, the duties and every part of the terms it has no words for", async () => {
    const user = userEvent.setup();
    const [approved] = sample.preview.feeds;
    const described = sample.feedDetail("at-asfinag-events")?.description;
    replies["POST /preview"] = () =>
      Response.json({
        ...sample.preview,
        feeds: [
          {
            ...approved,
            description: {
              ...described,
              terms: { ...(described?.terms as object), revision: "2.1", audience: { eu: true } },
              credentials: {
                ...(described?.credentials as object),
                accountChanges: { asfinag: 2 },
              },
            },
          },
        ],
      });
    const dialog = await reviewFeed(user);
    await within(dialog).findByText("Credentials needed");
    const row = (label: string) =>
      within(dialog).getByText(label, { selector: "dt" }).nextSibling?.textContent;
    expect(row("Credentials needed")).toBe("at-asfinag-events.password, at-asfinag-events.user");
    expect(row("How they are sent")).toBe(
      "User name and password (user: user, password: password)",
    );
    expect(row("Another account since")).toBe("asfinag, changed 2 times");
    expect(row("Obligations")).toBe("credit the source, say that data was changed");
    expect(row("Version of the terms")).toBe("2.1");
    expect(row("Raw files")).toBe("May be kept as received");
    expect(row("audience")).toBe("eu: yes");
    expect(dialog.textContent).not.toContain("[object Object]");
  });

  it("says that nobody counted what a change deletes, and not that it is nothing", async () => {
    const user = userEvent.setup();
    const [approved] = sample.preview.feeds;
    const outputs = { kept: ["speeds"], adds: [], removes: ["history"], ends: [], peers: [] };
    replies["POST /preview"] = () =>
      Response.json({ ...sample.preview, feeds: [{ ...approved, outputs }] });
    const dialog = await reviewFeed(user);
    expect(await within(dialog).findByText(/How many records that takes is unknown/)).toBeVisible();
    expect(dialog.textContent).not.toMatch(/with 0 readings/);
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
    expect(button("Preview again", within(dialog))).toBeEnabled();
  });
});

describe("an answer that is lost", () => {
  const LOSSES: readonly (readonly [string, () => Reply])[] = [
    ["the connection breaks", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["nobody waits any longer", () => Promise.reject(new DOMException("", "TimeoutError"))],
    ["the service cannot match a retry", () => failure(409, "CONDITIONS_UNCERTAIN")],
    ["the host gives up", () => failure(502, "CONDITIONS_UNCERTAIN")],
    ["something in between fails", () => new Response("Bad gateway", { status: 504 })],
    ["it cannot be read", () => Response.json({ unexpected: true })],
  ];
  it.each(LOSSES)("offers no second apply while %s", async (_what, reply) => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = reply;
    await user.click(button("Apply", within(dialog)));
    expect(await within(dialog).findByText("The outcome is unknown")).toBeVisible();
    expect(button("Apply", within(dialog))).toBeDisabled();

    // The service finds this attempt by its own name. It is asked as often as it takes.
    const look = attempted("POST", "/apply");
    replies[look] = () => failure(502, "CONDITIONS_UNREACHABLE");
    await user.click(button("Look up the result", within(dialog)));
    expect(await within(dialog).findByText(/cannot be asked right now/)).toBeVisible();
    replies[look] = () =>
      Response.json({
        state: "running",
        decision: {
          ...sample.decisions[0],
          outcome: "restricted",
          baseRevision: 7,
          preview: "a".repeat(64),
          result: {},
        },
      });
    await user.click(button("Look up the result", within(dialog)));
    expect(await within(dialog).findByText("The decision is still pending")).toBeVisible();
    expect(within(dialog).getByText(`7.${"a".repeat(64)}`)).toBeVisible();
    expect(within(dialog).getByText(/Only what it takes away is in force/)).toBeVisible();
    expect(button("Apply", within(dialog))).toBeDisabled();
    replies[look] = () => Response.json({ state: "decided", decision: sample.decisions[0] });
    await user.click(button("Look again", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Applied at revision 12"));
    expect(requests("POST", "/apply")).toHaveLength(1);
  });

  it("blocks replay of a reserved request until the operator checks its effects", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = () => failure(502, "CONDITIONS_UNCERTAIN");
    await user.click(button("Apply", within(dialog)));
    replies[attempted("POST", "/apply")] = () => Response.json({ state: "claimed" });
    await user.click(await within(dialog).findByRole("button", { name: "Look up the result" }));
    expect(await within(dialog).findByText("Request received, outcome unknown")).toBeVisible();
    expect(button("Apply", within(dialog))).toBeDisabled();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(button("Review and approve (1)"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(button("I checked that processing stopped and verified the effects"));
    await user.click(button("Review and approve (1)"));
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(requests("POST", "/apply")).toHaveLength(1);
  });

  it("keeps the original request when retrying after an empty lookup", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = () => failure(502, "CONDITIONS_UNCERTAIN");
    await user.click(button("Apply", within(dialog)));
    replies[attempted("POST", "/apply")] = () => Response.json({ state: "none" });
    await user.click(await within(dialog).findByRole("button", { name: "Look up the result" }));
    expect(await within(dialog).findByText("No decision is visible yet")).toBeVisible();
    replies["POST /apply"] = () => Response.json(sample.decisions[0]);
    await user.click(button("Apply", within(dialog)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Applied at revision 12"));
    const [first, second] = requests("POST", "/apply").map(
      ({ body }) => (body as { request: string }).request,
    );
    expect(second).toBe(first);
  });

  type User = ReturnType<typeof userEvent.setup>;
  const bulk = (select: string, action: string) => async (user: User) => {
    await user.type(await screen.findByRole("textbox", { name: "Search feeds" }), "traffic");
    await user.click(await screen.findByRole("checkbox", { name: select }));
    await user.click(button(action));
  };
  const MUTATIONS: readonly {
    sends: readonly [method: string, path: string];
    tab: string;
    begin: (user: User) => Promise<void>;
    confirm: string;
    done: string;
  }[] = [
    {
      sends: ["POST", "/pause"],
      tab: "feeds",
      begin: bulk("Select Digitraffic (Finland)", "Pause (1)"),
      confirm: "Pause",
      done: "1 feed paused",
    },
    {
      sends: ["POST", "/resume"],
      tab: "feeds",
      begin: bulk("Select Fintraffic TMS traffic speed (Finland)", "Resume (1)"),
      confirm: "Resume",
      done: "1 feed resumed",
    },
    {
      sends: ["POST", "/deny"],
      tab: "feeds",
      begin: bulk("Select Digitraffic (Finland)", "Deny at once (1)"),
      confirm: "Deny",
      done: "1 source denied at revision 12",
    },
    {
      sends: ["POST", "/repair"],
      tab: "status",
      begin: async (user) => user.click(await screen.findByRole("button", { name: "Repair" })),
      confirm: "Repair",
      done: "Repaired at revision 12",
    },
    {
      sends: ["POST", "/accounts/mobilithek/revoke"],
      tab: "accounts",
      begin: async (user) =>
        user.click(await screen.findByRole("button", { name: "Revoke credentials of mobilithek" })),
      confirm: "Revoke",
      done: "Credentials of mobilithek revoked",
    },
    {
      sends: ["PUT", "/accounts/sg-lta/credentials"],
      tab: "accounts",
      begin: async (user) => {
        await user.click(await screen.findByRole("button", { name: "Credentials for sg-lta" }));
        await user.type(await screen.findByLabelText(/LTA DataMall AccountKey/), "key");
        await user.click(await screen.findByRole("radio", { name: /same account with the same/ }));
      },
      confirm: "Save credentials",
      done: "Credentials of sg-lta saved",
    },
    {
      sends: ["POST", "/accounts/eumetsat/login/import"],
      tab: "accounts",
      begin: async (user) => {
        await user.click(await screen.findByRole("button", { name: "Log in to eumetsat" }));
        await user.click(await screen.findByRole("button", { name: /refresh token instead/ }));
        await user.type(await screen.findByLabelText(/^Refresh token/), "token");
      },
      confirm: "Finish login",
      done: "Logged in to eumetsat",
    },
    {
      sends: ["POST", "/release/check"],
      tab: "importers",
      begin: async (user) =>
        user.click(await screen.findByRole("button", { name: "Check for updates" })),
      confirm: "Check for updates",
      done: "The publisher withdrew something, in force at revision 12",
    },
  ];
  it.each(MUTATIONS.map((mutation, index) => [mutation.sends.join(" "), mutation, index] as const))(
    "stays unknown for %s until the decision is found",
    async (_name, { sends, tab, begin, confirm, done }, index) => {
      const user = userEvent.setup();
      replies[sends.join(" ")] = LOSSES[index % LOSSES.length]?.[1] ?? (() => Response.error());
      open(`?tab=${tab}`);
      await begin(user);
      await withReason(user, confirm);
      const dialog = within(screen.getByRole("dialog"));
      await user.click(await dialog.findByRole("button", { name: "Look up the result" }));
      await waitFor(() =>
        expect(requests("GET", attempted(...sends).slice("GET ".length))).toHaveLength(1),
      );
      expect(await dialog.findByText(/cannot be asked right now/)).toBeVisible();
      const again = dialog.queryByRole("button", { name: confirm });
      if (again) expect(again).toBeDisabled();
      replies[attempted(...sends)] = () =>
        Response.json({
          state: "decided",
          decision: { ...sample.decisions[0], result: { denied: ["fi-digitraffic-events"] } },
        });
      await user.click(dialog.getByRole("button", { name: "Look up the result" }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(done));
      expect(requests(...sends)).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("leaves no doubt about a bundle the host found too large", async () => {
    const user = userEvent.setup();
    replies["POST /release/import"] = () => failure(413, "CONDITIONS_TOO_LARGE");
    open("?tab=importers");
    await screen.findByRole("button", { name: "Upload a bundle" });
    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["bundle"], "release.bundle"),
    );
    await withReason(user, "Upload a bundle");
    const dialog = within(screen.getByRole("dialog"));
    expect(await dialog.findByText("This is larger than the service accepts.")).toBeVisible();
    expect(dialog.queryByText("The outcome is unknown")).toBeNull();
    expect(dialog.getByRole("button", { name: "Upload a bundle" })).toBeEnabled();
  });

  it("keeps an unresolved attempt in sight and blocks a second write after closing", async () => {
    const user = userEvent.setup();
    const dialog = await reviewFeed(user);
    await accept(user, dialog);
    replies["POST /apply"] = () => failure(502, "CONDITIONS_UNCERTAIN");
    await user.click(button("Apply", within(dialog)));
    await within(dialog).findByText("The outcome is unknown");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      await screen.findByText(/Review and approve feeds: The outcome is unknown/),
    ).toBeVisible();
    await user.click(button("Review and approve (1)"));
    expect(screen.queryByRole("dialog")).toBeNull();
    replies[attempted("POST", "/apply")] = () => Response.json({ state: "none" });
    await user.click(button("Look up the result"));
    expect(await screen.findByText(/No decision is visible yet/)).toBeVisible();
    replies[attempted("POST", "/apply")] = () =>
      Response.json({ state: "decided", decision: sample.decisions[0] });
    await user.click(button("Look again"));
    expect(await screen.findByText(/revision 12/i)).toBeVisible();
    expect(requests("POST", "/apply")).toHaveLength(1);
  });

  it("stays in sight after the dialog was closed, until somebody found out", async () => {
    const user = userEvent.setup();
    replies["POST /pause"] = () => failure(502, "CONDITIONS_UNCERTAIN");
    open("?tab=feeds");
    await bulk("Select Digitraffic (Finland)", "Pause (1)")(user);
    await withReason(user, "Pause");
    const dialog = within(screen.getByRole("dialog"));
    await dialog.findByText("The outcome is unknown");
    await user.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("tab", { name: "Decisions" }));
    expect(await screen.findByText("Pause (1): The outcome is unknown")).toBeVisible();
    replies[attempted("POST", "/pause")] = () =>
      Response.json({
        state: "decided",
        decision: {
          ...sample.decisions[0],
          outcome: "refused",
          revision: undefined,
          result: {
            blockers: [{ code: "unknown_feed", message: "no such feed", remedy: "choose another" }],
          },
        },
      });
    await user.click(button("Look up the result"));
    expect(await screen.findByText(/Refused. Nothing changed/)).toBeVisible();
    expect(screen.getByText(/no such feed: choose another/)).toBeVisible();
    await user.click(button("Close"));
    expect(screen.queryByText(/Refused. Nothing changed/)).toBeNull();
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
    // Previously supplied by the deployment. The managed version is still zero.
    expect(button("Save credentials", within(dialog))).toBeDisabled();
    await user.click(within(dialog).getByRole("radio", { name: /another account/ }));
    await user.click(button("Save credentials", within(dialog)));
    expect(await within(dialog).findByText(/the key is too short/)).toBeVisible();
    expect(field).toHaveValue("");
    expect(requests("PUT", "/accounts/sg-lta/credentials")[0]?.body).toEqual({
      values: { api_key: SECRET },
      access: "changed",
      seen: { version: 0, identity: 0 },
      reason: "own key",
      request: NAME,
    });
    // Neither the page nor a cache holds what was typed.
    expect(document.body.innerHTML).not.toContain(SECRET);
    const cached = [...client.getQueryCache().getAll(), ...client.getMutationCache().getAll()].map(
      (entry) => JSON.stringify(entry.state),
    );
    expect(cached.join()).not.toContain(SECRET);
  });

  it("records the deployment's access change without taking a second set of credentials", async () => {
    const user = userEvent.setup();
    replies["GET /accounts"] = () =>
      Response.json(
        sample.accounts.map((account) =>
          account.account === "sg-lta"
            ? {
                ...account,
                authority: "deployment",
                waiting: [],
                fields: account.fields.map((field) => ({ ...field, held: true })),
              }
            : account,
        ),
      );
    replies["PUT /accounts/sg-lta/credentials"] = () => Response.json(sample.decisions[0]);
    open("?tab=accounts");
    await user.click(await screen.findByRole("button", { name: "Credentials for sg-lta" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByLabelText(/LTA DataMall AccountKey/)).not.toBeInTheDocument();
    await user.type(dialog.getByRole("textbox", { name: /Reason/ }), "provider changed");
    const save = button("Record access", dialog);
    expect(save).toBeDisabled();
    await user.click(dialog.getByRole("radio", { name: /another account/ }));
    await user.click(save);
    expect(requests("PUT", "/accounts/sg-lta/credentials")[0]?.body).toEqual({
      access: "changed",
      seen: { version: 0, identity: 0 },
      reason: "provider changed",
      request: NAME,
    });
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
    // What the other answer costs stands beside it.
    expect(
      within(dialog).getByText(/approval of this feed ends .*: de-nw-koeln-events/),
    ).toBeVisible();
    await user.click(within(dialog).getByRole("radio", { name: /same account with the same/ }));
    // Somebody else replaces them meanwhile. This answer was about what the dialog shows.
    replies["GET /accounts"] = () =>
      Response.json(
        sample.accounts.map((account) =>
          account.account === "mobilithek" ? { ...account, version: 3, identity: 2 } : account,
        ),
      );
    await act(() => client.invalidateQueries());
    replies["PUT /accounts/mobilithek/credentials"] = () => failure(409, "CONDITIONS_STALE");
    await user.click(button("Save credentials", within(dialog)));
    expect(requests("PUT", "/accounts/mobilithek/credentials")[0]?.body).toMatchObject({
      access: "same",
      seen: { version: 2, identity: 1 },
    });
    expect(
      await within(dialog).findByText(/Something else was decided meanwhile, so nothing/),
    ).toBeVisible();
  });

  it("says which approved feeds stop before credentials are revoked", async () => {
    const user = userEvent.setup();
    open("?tab=accounts");
    await user.click(
      await screen.findByRole("button", { name: "Revoke credentials of mobilithek" }),
    );
    expect(await screen.findByText(/This feed stops at once: de-nw-koeln-events/)).toBeVisible();
    // The account says so itself: the list of feeds is not asked for it.
    expect(requests("GET", "/feeds")).toHaveLength(0);
  });

  const accountWith = (name: string, over: object) => {
    replies["GET /accounts"] = () =>
      Response.json(
        sample.accounts.map((account) =>
          account.account === name ? { ...account, ...over } : account,
        ),
      );
  };
  const refused = { state: "refused", error: "invalid_grant" };

  it("counts a refused login as a stored one, which can be revoked", async () => {
    const user = userEvent.setup();
    accountWith("eumetsat", { login: refused });
    open("?tab=accounts");
    expect(await screen.findByText("Login refused")).toBeVisible();
    await user.click(screen.getByRole("combobox", { name: "Standing" }));
    await user.click(screen.getByRole("option", { name: "No credentials" }));
    expect(screen.queryByText("eumetsat")).toBeNull();
    await user.click(screen.getByRole("combobox", { name: "Standing" }));
    await user.click(screen.getByRole("option", { name: "Credentials held" }));
    await user.click(button("Revoke credentials of eumetsat"));
    replies["POST /accounts/eumetsat/revoke"] = () => Response.json(sample.decisions[0]);
    await withReason(user, "Revoke");
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Credentials of eumetsat revoked"));
  });

  it("offers to enter, not to replace, values where only a login is stored", async () => {
    accountWith("sg-lta", { authority: "none", login: refused });
    open("?tab=accounts");
    expect(await screen.findByRole("button", { name: "Credentials for sg-lta" })).toHaveTextContent(
      "Enter",
    );
    expect(button("Revoke credentials of sg-lta")).toBeVisible();
  });

  it("keeps the code and sends nothing while the login is not complete, however it is sent", async () => {
    const user = userEvent.setup();
    accountWith("eumetsat", { accessRequired: true });
    open("?tab=accounts");
    await user.click(await screen.findByRole("button", { name: "Log in to eumetsat" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(button(/refresh token instead/, within(dialog)));
    const token = within(dialog).getByLabelText(/^Refresh token/);
    const reason = within(dialog).getByRole("textbox", { name: /Reason/ });
    await user.type(token, SECRET);
    await user.type(reason, "  ");
    const submit = () => fireEvent.submit(token.closest("form") as HTMLFormElement);
    submit();
    await user.type(reason, "fires");
    submit();
    expect(token).toHaveValue(SECRET);
    expect(requests("POST", "/accounts/eumetsat/login/import")).toHaveLength(0);
    await user.click(within(dialog).getByRole("radio", { name: /same account with the same/ }));
    submit();
    submit();
    await waitFor(() =>
      expect(requests("POST", "/accounts/eumetsat/login/import")).toHaveLength(1),
    );
  });

  it("lets the actions wrap beside the name on a phone", async () => {
    open("?tab=accounts");
    const actions = (await screen.findByRole("button", { name: "Log in to eumetsat" }))
      .parentElement as HTMLElement;
    const css = document.head.textContent ?? "";
    const rules = [...actions.classList].flatMap((name) =>
      css.split("@container (max-width: 44rem)").filter((rule) => rule.startsWith(`{.${name}{`)),
    );
    expect(rules.join()).toMatch(/^[^}]*flex-wrap:wrap/);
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
      seen: { version: 0, identity: 0 },
      reason: "fires",
      request: NAME,
    });
  });
});

describe("limits, costs and decisions", () => {
  it("distinguishes what the publisher sends from the records already inside the area", async () => {
    replies["GET /costs"] = () =>
      Response.json({
        capacity: {
          ...sample.capacity,
          feeds: [
            {
              ...sample.capacity.feeds[0],
              acquires: { what: "source", coverage: ["FI"], area: "beyond", insideArea: 1 },
            },
            { ...sample.capacity.feeds[1], acquires: { what: "cell", coverage: ["NL"] } },
          ],
        },
      });
    open("?tab=limits");
    expect(await screen.findByText("Whole feed (FI), extends beyond your area")).toBeVisible();
    expect(screen.getByText("100% of current records inside your area")).toBeVisible();
    expect(screen.getByText("Counts retries. Resets at midnight UTC.")).toBeVisible();
    expect(screen.getByText("One cell per request (NL)")).toBeVisible();
  });

  it("says by how much a feed is over a limit, and when a trial is repeated", async () => {
    const { capacity } = sample.troubled(Date.now());
    replies["GET /costs"] = () => Response.json({ capacity });
    open("?tab=limits");
    const over = within((await screen.findAllByRole("alert"))[0] as HTMLElement);
    expect(over.getByText("nl-ndw-flow is stopped by a limit")).toBeVisible();
    expect(
      over.getByText(
        "Downloads a day: all feeds together need 5.7 GB. The limit is 5 GB, so this is 700 MB too much. This feed takes 4.4 GB of it.",
      ),
    ).toBeVisible();
    expect(
      over.getByText(/ask for the feed less often.* It then goes on by itself\.$/),
    ).toBeVisible();
    expect(screen.getByText(/^The next one starts by itself in 24 minutes \(/)).toHaveTextContent(
      "2 trials in a row had no result.",
    );
    // The same is not said twice.
    expect(screen.queryByText(/stands still because it does not fit/)).toBeNull();
  });

  it("says that a limit cannot be checked, instead of by how much it is passed", async () => {
    const { capacity } = sample.troubled(Date.now());
    const overLimit = { limit: "deviceWritesPerDay", allowed: 5e9 };
    replies["GET /costs"] = () =>
      Response.json({
        capacity: {
          ...capacity,
          feeds: capacity.feeds.map((feed) => (feed.overLimit ? { ...feed, overLimit } : feed)),
        },
      });
    open("?tab=limits", "de");
    expect(await screen.findByText(/Gib den Faktor an oder entferne die Grenze/)).toBeVisible();
  });

  it("words a range by what is known and sends only the limits that differ", async () => {
    const user = userEvent.setup();
    open("?tab=limits");
    const totals = within(await screen.findByRole("table", { name: "Totals" }));
    expect(totals.getByText("4,320")).toBeVisible();
    expect(totals.getAllByText(/^At least /).length).toBeGreaterThan(0);
    expect(totals.getAllByText("Unknown").length).toBeGreaterThan(0);
    expect(totals.getByText("CPU time per day (ms)")).toBeVisible();
    expect(screen.getByText("Database space needed")).toBeVisible();
    expect(screen.getByText("Trial with the next poll")).toBeVisible();
    expect(totals.getAllByText("1 measured, 1 unknown").length).toBeGreaterThan(0);
    expect(
      screen.getByText("fi-digitraffic-events is fetched whole, however small your area is."),
    ).toBeVisible();
    await user.type(screen.getByRole("textbox", { name: "Downloads a day (GB)" }), "50");
    await user.type(screen.getByRole("textbox", { name: "CPU time per day (ms)" }), "300");
    await user.type(screen.getByRole("textbox", { name: "Peak memory (GB)" }), "1.5");
    await user.type(screen.getByRole("textbox", { name: "Maintenance space (GB)" }), "6");
    await user.type(screen.getByRole("textbox", { name: "Data sent to peers per day (GB)" }), "2");
    await user.click(button("Review limits"));
    await waitFor(() => expect(requests("POST", "/preview")).toHaveLength(1));
    expect(requests("POST", "/preview")[0]?.body).toEqual({
      change: {
        capacity: {
          downloadPerDay: 5e10,
          cpuMsPerDay: 300,
          peakMemoryBytes: 1.5e9,
          maintenanceBytes: 6e9,
          peerEgressPerDay: 2e9,
        },
      },
    });
  });

  it("takes no area whose west is not west of its east, as the service would not", async () => {
    const user = userEvent.setup();
    open("?tab=limits");
    const sides = { West: "5.1", South: "52.2", East: "4.7", North: "52.5" };
    for (const [side, value] of Object.entries(sides))
      await user.type(await screen.findByRole("textbox", { name: side }), value);
    expect(button("Review limits")).toBeDisabled();
    fireEvent.submit(screen.getByRole("textbox", { name: "West" }).closest("form") as Element);
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.clear(screen.getByRole("textbox", { name: "West" }));
    await user.type(screen.getByRole("textbox", { name: "West" }), "4.1");
    expect(button("Review limits")).toBeEnabled();
  });

  it("names who decided, here and on the host", async () => {
    open("?tab=decisions");
    const table = within(await screen.findByRole("table", { name: "Decisions" }));
    expect(table.getByText("Ada")).toBeVisible();
    expect(table.getByText("operator, on the host")).toBeVisible();
    expect(table.getByText("Only restrictions, at 11")).toBeVisible();
  });

  it("names no revision for a decision that has none, such as an export", async () => {
    replies["GET /decisions"] = () =>
      Response.json([{ ...sample.decisions[0], action: "setup-export", revision: undefined }]);
    open("?tab=decisions", "de");
    expect(await screen.findByText("Wirksam")).toBeVisible();
  });

  it("lists the costs recorded by the service with the decision that accepted them", async () => {
    const uncertainCost = ["storage is unknown", "downloads may exceed the limit"];
    replies["GET /decisions"] = () =>
      Response.json([{ ...sample.decisions[0], result: { uncertainCost } }, sample.decisions[1]]);
    open("?tab=decisions", "de");
    const table = within(await screen.findByRole("table", { name: "Entscheidungen" }));
    const row = within(table.getByRole("row", { name: /Finnish roadworks/ }));
    expect(row.getByText("Akzeptierte Risiken")).toBeVisible();
    // The service words them in English, which the page says before it shows them.
    expect(row.getByText(uncertainCost[0] ?? "")).not.toBeVisible();
    await userEvent.click(row.getByText("Einzelheiten vom Dienst (Englisch)"));
    expect(row.getByText(uncertainCost[0] ?? "")).toBeVisible();
    for (const cost of uncertainCost) expect(row.getByText(cost)).toHaveAttribute("lang", "en");
    expect(table.getAllByText("Akzeptierte Risiken")).toHaveLength(1);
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
    expect(screen.getByText(message)).not.toBeVisible();
    await userEvent.click(screen.getByText("Einzelheiten vom Dienst (Englisch)"));
    expect(screen.getByText(message)).toBeVisible();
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
