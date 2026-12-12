import type { AdminExtensionInstallPreview } from "@openmapx/core/api-contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen, userEvent, within } from "@/test";
import { preview as basePreview, rating } from "@/test/extensionAdmin";
import {
  ExtensionInstallReviewDialog,
  ExtensionRefusalDialog,
} from "./ExtensionInstallReviewDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));

afterEach(cleanup);

type Preview = AdminExtensionInstallPreview;
type Service = Preview["services"][number];
type Setting = Preview["settings"][number];

const props = {
  busy: false,
  action: "install" as const,
  onClose: () => {},
  onConfirm: () => {},
};

function service(overrides: Partial<Service> = {}): Service {
  return {
    id: "demo",
    name: "Demo service",
    version: "2.1.0",
    optional: false,
    repositoryCommit: "a".repeat(40),
    imageDigest: `sha256:${"0123456789ab".repeat(5)}abcd`,
    hostPorts: [],
    grants: [],
    securityRating: { ...rating, score: 7, hostPorts: 0, factors: [] },
    ...overrides,
  };
}

function previewWith(overrides: Partial<Preview> = {}): Preview {
  return basePreview({
    sourceTrust: "verified",
    services: [service()],
    ...overrides,
  });
}

/** The kinds in the order the platform describes them. */
const KIND_ORDER = [
  "host-path",
  "host-network",
  "device",
  "gpu",
  "capability",
  "privileged",
  "logging",
  "platform-service",
  "reachable-by-platform",
  "peer-services",
  "database-role",
];
const HOST_KINDS = new Set(["host-network", "device", "privileged"]);

function grant(id: string): Service["grants"][number] {
  const [kind = id, ...rest] = id.split(":");
  if (kind === "host-path") {
    const mode = rest.pop();
    return { id, kind, subject: rest.join(":"), risk: mode === "rw" ? "host" : "elevated" };
  }
  const subject = rest.join(":") || undefined;
  return {
    id,
    kind,
    ...(subject ? { subject } : {}),
    risk: HOST_KINDS.has(kind) ? "host" : "elevated",
  };
}

function previewWithGrants(ids: string[]): Preview {
  const grants = ids
    .map(grant)
    .sort((left, right) => KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind));
  return previewWith({ services: [service({ grants })] });
}

function previewWithServices(services: Partial<Service>[]): Preview {
  return previewWith({
    services: services.map((overrides, index) =>
      service({ id: `svc-${index}`, name: `Service ${index}`, ...overrides }),
    ),
  });
}

function setting(key: string, overrides: Partial<Setting> = {}): Setting {
  return {
    key,
    secret: false,
    generated: false,
    required: false,
    hasValue: false,
    targets: [{ component: "service:demo", key: key.toUpperCase() }],
    ...overrides,
  };
}

const previewWithRequiredSetting = (key: string) =>
  previewWith({ settings: [setting(key, { required: true })] });
const previewWithGeneratedSetting = (key: string) =>
  previewWith({ settings: [setting(key, { secret: true, generated: true })] });

function previewWithChanges(changes: Partial<NonNullable<Preview["changes"]>>): Preview {
  return previewWith({
    changes: {
      grants: [],
      addedHostPorts: [],
      addedRequiredSettings: [],
      addedIntegrations: [],
      addedCode: { backend: false, web: false },
      trustChange: null,
      reviewRequired: false,
      ...changes,
    },
  });
}

const FULL_ACCESS =
  "Code in this extension runs with full access to this instance and its users' data.";
const ISOLATED =
  "Its services run in their own containers, isolated from the platform except for the access listed below.";

describe("the install review", () => {
  it("states full access once for code that runs in the API", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ code: { backend: true, web: false } })}
        {...props}
      />,
    );
    expect(screen.getAllByText(FULL_ACCESS)).toHaveLength(1);
    expect(screen.queryByText(/The OpenMapX API loads it into its own process/)).toBeNull();
    expect(screen.getAllByText("Install it only if you trust its publisher.")).toHaveLength(1);
  });

  it("asks a community install for an explicit acknowledgement", async () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ sourceTrust: "community", code: { backend: true, web: false } })}
        {...props}
      />,
    );
    expect(screen.getByRole("button", { name: "Install extension" })).toBeDisabled();
    expect(screen.getByText(/^Nobody at OpenMapX has reviewed /)).toBeInTheDocument();
    expect(screen.queryByText("Not reviewed by OpenMapX.")).toBeNull();
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "I trust the author of this extension and want to install it.",
      }),
    );
    expect(screen.getByRole("button", { name: "Install extension" })).toBeEnabled();
  });

  it("claims no full access for services without grants, and still asks a community install to acknowledge them", async () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ sourceTrust: "community" })}
        {...props}
      />,
    );
    expect(screen.queryByText(/full access/)).toBeNull();
    expect(screen.getByText(ISOLATED)).toBeInTheDocument();
    expect(screen.getByText("Install it only if you trust its publisher.")).toBeInTheDocument();
    expect(
      screen.getByText("Runs in a default container with no additional access."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Install extension" })).toBeDisabled();
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "I trust the author of this extension and want to install it with the access listed below.",
      }),
    );
    expect(screen.getByRole("button", { name: "Install extension" })).toBeEnabled();
  });

  it("says what host-level grants reach and asks for the full acknowledgement", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          sourceTrust: "community",
          services: [service({ grants: [grant("host-path:/srv/tiles:rw")] })],
        })}
        {...props}
      />,
    );
    expect(
      screen.getByText(
        "Its containers get host-level access, marked below. They reach what that access opens on the host, outside the isolation OpenMapX gives a container.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(FULL_ACCESS)).toBeNull();
    expect(screen.queryByText(ISOLATED)).toBeNull();
    expect(
      screen.getByRole("checkbox", {
        name: "I trust the author of this extension and want to install it.",
      }),
    ).toBeInTheDocument();
  });

  it("treats browser code as full access: it runs unsandboxed with the session of whoever opens the page", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          sourceTrust: "community",
          services: [],
          code: { backend: false, web: true },
        })}
        {...props}
      />,
    );
    expect(
      screen.getByText(
        "Its browser code runs unsandboxed in the web app and in the mobile app's web view for every visitor, with the page's full access to the visitor's session, account and data: for an administrator, full access to this instance.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Its browser code runs/).closest(".MuiAlert-root")?.className).toMatch(
      /Warning/,
    );
    expect(
      screen.getByRole("checkbox", {
        name: "I trust the author of this extension and want to install it.",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/with the access listed below/)).toBeNull();
  });

  it("asks for an update's acknowledgement in an update's words", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ sourceTrust: "community", code: { backend: true, web: false } })}
        {...props}
        action="update"
      />,
    );
    expect(
      screen.getByRole("checkbox", {
        name: "I trust the author of this extension and want to update it.",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Update it only if you trust its publisher.")).toBeInTheDocument();
    expect(screen.queryByText(/Install it only/)).toBeNull();
  });

  it("titles the problems of an update review in an update's words", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ problems: ["a problem"], confirmation: null })}
        {...props}
        action="update"
      />,
    );
    expect(screen.getByText("This extension cannot be updated here")).toBeInTheDocument();
    expect(screen.queryByText("This extension cannot be installed here")).toBeNull();
  });

  it("titles a refused update preview in an update's words", () => {
    render(
      <ExtensionRefusalDialog
        refusal={{ message: "refusalRevoked", detail: ["Delisted"] }}
        action="update"
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("This extension cannot be updated here")).toBeInTheDocument();
  });

  it("shows no acknowledgement for a verified extension", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ sourceTrust: "verified" })}
        {...props}
      />,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("links the changelog when the preview has one", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ changelog: "https://example.org/changes" })}
        {...props}
      />,
    );
    const link = screen.getByRole("link", { name: "What changed in this version" });
    expect(link).toHaveAttribute("href", "https://example.org/changes");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("links no changelog that is not a web address", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ changelog: "javascript:alert(1)" })}
        {...props}
      />,
    );
    expect(screen.queryByRole("link", { name: "What changed in this version" })).toBeNull();
  });

  it("names each Linux capability requested by a service", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithGrants(["capability:CHOWN", "capability:NET_RAW"])}
        {...props}
      />,
    );
    expect(screen.getByText("Hold the Linux capability CHOWN")).toBeInTheDocument();
    expect(screen.getByText("Hold the Linux capability NET_RAW")).toBeInTheDocument();
  });

  it("lists each grant in words, host-level grants first", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithGrants(["gpu", "privileged", "host-path:/srv/media:ro"])}
        {...props}
      />,
    );
    const items = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(items.slice(0, 3)).toEqual([
      "Run privileged, with full control of the host",
      "Read the host directory /srv/media",
      "Use the host's graphics processors",
    ]);
  });

  it("marks host-level grants by more than colour and says what an approval of gpu and logging covers", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithGrants(["gpu", "logging", "privileged", "host-network"])}
        {...props}
      />,
    );
    expect(screen.getAllByRole("img", { name: "Host-level access" })).toHaveLength(2);
    expect(screen.getAllByRole("img", { name: "Additional access" })).toHaveLength(2);
    expect(screen.getByText(/approval covers any driver and options/i)).toBeInTheDocument();
    expect(screen.getByText(/approval covers any logging driver/i)).toBeInTheDocument();
    expect(screen.getByText(/as a trusted proxy would/)).toBeInTheDocument();
  });

  it("names the database login and the platform service a service gets", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithGrants([
          "database-role:demo_writer",
          "platform-service:postgis",
          "platform-service:overpass",
          "reachable-by-platform",
        ])}
        {...props}
      />,
    );
    // The grant line claims no schemas; the note under it names the ones the role creates.
    expect(
      screen.getByText("Get a database login named demo_writer in the platform database"),
    ).toBeInTheDocument();
    expect(screen.getByText("Connect to the platform service postgis")).toBeInTheDocument();
    expect(screen.getByText(/regol-server or Overpass/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Services of different extensions on a shared network can reach each other.",
      ),
    ).toBeInTheDocument();
  });

  it("gives no shared-network notice for the extension's own peer network", () => {
    render(
      <ExtensionInstallReviewDialog preview={previewWithGrants(["peer-services"])} {...props} />,
    );
    expect(screen.getByText("Connect to the other services of this extension")).toBeInTheDocument();
    expect(screen.queryByText(/on a shared network can reach each other/)).toBeNull();
  });

  it("shows each service's version, commit, image and rating", () => {
    render(<ExtensionInstallReviewDialog preview={previewWith()} {...props} />);
    expect(screen.getByText("Demo service v2.1.0")).toBeInTheDocument();
    expect(screen.getByText(`Commit ${"a".repeat(40)}`)).toBeInTheDocument();
    expect(screen.getByText("Image 0123456789ab")).toBeInTheDocument();
    expect(screen.getByText("Security 7/8")).toBeInTheDocument();
  });

  it("says so when a service needs nothing beyond the default, and when it is optional", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithServices([{ grants: [], optional: true }])}
        {...props}
      />,
    );
    expect(
      screen.getByText("Runs in a default container with no additional access."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Not started by the install. You can enable it later under Services."),
    ).toBeInTheDocument();
  });

  it("lists the effective host ports", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithServices([
          { hostPorts: [{ host: 8080, container: 80, protocol: "tcp", bindAddress: "127.0.0.1" }] },
        ])}
        {...props}
      />,
    );
    expect(screen.getByText("127.0.0.1:8080 → container 80/tcp")).toBeInTheDocument();
  });

  it("says each fact about server and browser code once", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ code: { backend: true, web: true } })}
        {...props}
      />,
    );
    expect(screen.getAllByText(FULL_ACCESS)).toHaveLength(1);
    expect(screen.getAllByText(/Its browser code runs unsandboxed in the web app/)).toHaveLength(1);
    expect(screen.queryByText(/interface code/)).toBeNull();
  });

  it("shows the problems and offers no confirmation when the extension cannot be installed", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          problems: ['Service "demo": a role may create at most 8 schemas'],
          confirmation: null,
        })}
        {...props}
      />,
    );
    expect(screen.getByText("This extension cannot be installed here")).toBeInTheDocument();
    const problem = screen.getByText('Service "demo": a role may create at most 8 schemas');
    // Each problem is marked, so wrapped problems do not run together.
    expect(problem.closest("ul")).toHaveStyle({ listStyleType: "disc" });
    expect(screen.queryByRole("button", { name: "Install extension" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
  });

  it("keeps the original warning and rating when translation parameters are missing", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          warnings: ["Stored warning"],
          warningDetails: [{ code: "hostPath", params: {} }],
          services: [
            service({
              securityRating: {
                ...rating,
                factors: ["Stored factor"],
                factorDetails: [{ code: "hostGrants", delta: -2, params: {} }],
              },
            }),
          ],
        })}
        {...props}
      />,
    );
    expect(screen.getByText("Stored warning")).toBeVisible();
    expect(screen.getByText("Stored factor")).toBeVisible();
  });

  it("shows a host directory that must exist and one that is missing", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          services: [service({ grants: [grant("host-path:/srv/media:rw")] })],
          warningDetails: [
            { code: "hostPath", params: { service: "demo", path: "/srv/media", mode: "rw" } },
          ],
          warnings: [
            'Service "demo" mounts the host directory /srv/media (writable), which must exist on the host before the install',
          ],
          problems: [
            "Host path /srv/media does not exist on the host; create it before installing",
          ],
          confirmation: null,
        })}
        {...props}
      />,
    );
    expect(screen.getByText("Read and write the host directory /srv/media")).toBeInTheDocument();
    const notes = screen.getByText("Before you install").closest("[role=alert]");
    if (!(notes instanceof HTMLElement)) throw new Error("no notes");
    expect(within(notes).getByText(/Create this directory before installing/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Host path /srv/media does not exist on the host; create it before installing",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install extension" })).toBeNull();
  });

  it("marks a missing host directory on its grant line", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          services: [
            service({
              grants: [grant("host-path:/srv/media:rw"), grant("host-path:/srv/present:ro")],
            }),
          ],
          missingHostPaths: ["/srv/media"],
          problems: [
            "Host path /srv/media does not exist on the host; create it before installing",
          ],
          confirmation: null,
        })}
        {...props}
      />,
    );
    const missing = screen.getByText("Read and write the host directory /srv/media").closest("li");
    const present = screen.getByText("Read the host directory /srv/present").closest("li");
    if (!missing || !present) throw new Error("no grant lines");
    expect(
      within(missing).getByText("This directory does not exist on the host."),
    ).toBeInTheDocument();
    expect(within(present).queryByText("This directory does not exist on the host.")).toBeNull();
  });

  it("shows the schemas a database role creates and its search path", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          services: [service({ grants: [grant("database-role:demo_writer")] })],
          databaseRoles: [
            {
              name: "demo_writer",
              serviceIds: ["demo"],
              createSchemas: ["demo", "demo_archive"],
              searchPath: ["demo", "demo_archive", "extensions"],
            },
          ],
        })}
        {...props}
      />,
    );
    const line = screen.getByText(/Get a database login named demo_writer/).closest("li");
    if (!line) throw new Error("no grant line");
    expect(
      within(line).getByText(
        "It creates the schemas demo, demo_archive. Search path: demo, demo_archive, extensions.",
      ),
    ).toBeInTheDocument();
  });

  it("blocks confirmation until required settings are entered and sends them with the fingerprint", async () => {
    const onConfirm = vi.fn();
    const preview = previewWithRequiredSetting("instanceId");
    render(<ExtensionInstallReviewDialog preview={preview} {...props} onConfirm={onConfirm} />);
    expect(screen.getByRole("button", { name: "Install extension" })).toBeDisabled();
    expect(screen.getByText("Required")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/instanceId/), "maps.example.org");
    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(onConfirm).toHaveBeenCalledWith({
      confirmation: preview.confirmation,
      settings: { instanceId: "maps.example.org" },
    });
  });

  it("shows optional settings as empty optional fields and lets confirmation proceed without them", async () => {
    const onConfirm = vi.fn();
    const preview = previewWith({
      settings: [
        setting("crowdLicense", { required: false, hasValue: false }),
        setting("crowdSourceUri", { required: false, hasValue: false }),
      ],
    });
    render(<ExtensionInstallReviewDialog preview={preview} {...props} onConfirm={onConfirm} />);
    const license = screen.getByLabelText(/crowdLicense/);
    const sourceUri = screen.getByLabelText(/crowdSourceUri/);
    expect(license).toHaveValue("");
    expect(license).not.toBeRequired();
    expect(sourceUri).toHaveValue("");
    expect(sourceUri).not.toBeRequired();
    expect(screen.getAllByText("Optional")).toHaveLength(2);
    const installButton = screen.getByRole("button", { name: "Install extension" });
    expect(installButton).toBeEnabled();
    await userEvent.click(installButton);
    expect(onConfirm).toHaveBeenCalledWith({
      confirmation: preview.confirmation,
      settings: {},
    });
  });

  it("asks for a secret in a password field that is never filled in", async () => {
    const onConfirm = vi.fn();
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          settings: [
            setting("relayToken", { secret: true, required: true }),
            setting("storedToken", { secret: true, hasValue: true }),
          ],
        })}
        {...props}
        onConfirm={onConfirm}
      />,
    );
    const secret = screen.getByLabelText(/relayToken/);
    expect(secret).toHaveAttribute("type", "password");
    expect(secret).toHaveValue("");
    expect(screen.getByLabelText(/storedToken/)).toHaveValue("");
    expect(screen.getByText("Leave empty to keep the stored value.")).toBeInTheDocument();
    await userEvent.type(secret, "s3cr$t");
    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    expect(onConfirm).toHaveBeenCalledWith({
      confirmation: "b".repeat(64),
      settings: { relayToken: "s3cr$t" },
    });
  });

  it("shows no field for a generated setting", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithGeneratedSetting("secretsKey")}
        {...props}
      />,
    );
    expect(screen.queryByLabelText(/secretsKey/)).toBeNull();
    expect(screen.getByText("Created automatically.")).toBeInTheDocument();
  });

  it("puts a refusal of a setting on its field and announces it", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithRequiredSetting("instanceId")}
        {...props}
        fieldErrors={{ instanceId: "may hold at most 8192 characters" }}
      />,
    );
    const field = screen.getByLabelText(/instanceId/);
    expect(field).toHaveAttribute("aria-invalid", "true");
    const message = screen.getByText("may hold at most 8192 characters");
    expect(message).toHaveAttribute("role", "alert");
    expect(field).toHaveAccessibleDescription("may hold at most 8192 characters");
  });

  it("shows what an update adds", () => {
    render(
      <ExtensionInstallReviewDialog
        {...props}
        action="update"
        preview={previewWithChanges({
          grants: [{ serviceId: "demo", added: ["privileged"], removed: [] }],
        })}
      />,
    );
    expect(
      within(screen.getByRole("region", { name: "What this update changes" })).getByText(
        /Run privileged/,
      ),
    ).toBeInTheDocument();
  });

  it("lists every kind of change an update brings, and says when it asks for nothing new", () => {
    const { unmount } = render(
      <ExtensionInstallReviewDialog
        {...props}
        action="update"
        preview={previewWithChanges({
          grants: [{ serviceId: "demo", added: ["gpu"], removed: ["logging"] }],
          addedHostPorts: ["127.0.0.1:9090/tcp"],
          addedRequiredSettings: ["instanceId"],
          reviewRequired: true,
        })}
      />,
    );
    const changes = within(screen.getByRole("region", { name: "What this update changes" }));
    expect(changes.getByText("Use the host's graphics processors")).toBeInTheDocument();
    expect(changes.getByText("Send its logs to a destination it chooses")).toBeInTheDocument();
    expect(changes.getByText("127.0.0.1:9090/tcp")).toBeInTheDocument();
    expect(changes.getByText("instanceId")).toBeInTheDocument();
    unmount();
    render(
      <ExtensionInstallReviewDialog {...props} action="update" preview={previewWithChanges({})} />,
    );
    expect(screen.getByText("This update asks for nothing new.")).toBeInTheDocument();
  });

  it("shows the integrations and code an update adds and a change of the source's trust", () => {
    render(
      <ExtensionInstallReviewDialog
        {...props}
        action="update"
        preview={{
          ...previewWithChanges({
            addedIntegrations: ["demo-int"],
            addedCode: { backend: true, web: true },
            trustChange: { from: "verified", to: "community" },
            reviewRequired: true,
          }),
          code: { backend: true, web: true },
        }}
      />,
    );
    const changes = within(screen.getByRole("region", { name: "What this update changes" }));
    expect(changes.getByText("New integrations")).toBeInTheDocument();
    expect(changes.getByText("demo-int")).toBeInTheDocument();
    expect(changes.getByText("This update adds code that runs in the API.")).toBeInTheDocument();
    expect(
      changes.getByText("This update adds code that runs in the browser."),
    ).toBeInTheDocument();
    // Each fact about the code once in the dialog, where the consent is asked.
    expect(screen.getAllByText(FULL_ACCESS)).toHaveLength(1);
    expect(screen.getAllByText(/Its browser code runs unsandboxed in the web app/)).toHaveLength(1);
    expect(
      changes.getByText("The source's trust changes from verified to community."),
    ).toBeInTheDocument();
    expect(changes.queryByText("This update asks for nothing new.")).toBeNull();
  });

  it("offers a backup before an update, ticked by default, and sends the choice", async () => {
    const onConfirm = vi.fn();
    render(
      <ExtensionInstallReviewDialog
        {...props}
        action="update"
        preview={previewWithChanges({})}
        onConfirm={onConfirm}
      />,
    );
    const backup = screen.getByRole("checkbox", {
      name: "Take a full backup first (the database and every volume marked for backup)",
    });
    expect(backup).toBeChecked();
    await userEvent.click(backup);
    await userEvent.click(screen.getByRole("button", { name: "Update extension" }));
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ backup: false }));
  });

  it("offers no backup for a first install", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({ sourceTrust: "verified" })}
        {...props}
      />,
    );
    expect(screen.queryByRole("checkbox", { name: /Back up/ })).toBeNull();
  });

  it("puts the focus into the dialog when it opens", () => {
    render(<ExtensionInstallReviewDialog preview={previewWith()} {...props} />);
    expect(screen.getByRole("dialog", { name: "Review Demo extension v2" })).toContainElement(
      document.activeElement as HTMLElement,
    );
  });
});

describe("following the job", () => {
  it("says the install runs and can be followed in Activity", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith()}
        {...props}
        job={{ status: "running" }}
      />,
    );
    expect(screen.getByText(/Installing Demo extension/)).toBeInTheDocument();
    expect(
      screen.getByText(/a service without a health check is watched for 30 seconds/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install extension" })).toBeNull();
  });

  it("says when the install finished", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith()}
        {...props}
        job={{ status: "succeeded" }}
      />,
    );
    expect(screen.getByText("Demo extension was installed.")).toBeInTheDocument();
  });

  it("explains a failed install: the step, the message and what was left behind", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith()}
        {...props}
        job={{
          status: "failed",
          failedStep: "health.wait",
          message: 'Install failed at step "health.wait": Service demo stopped while starting',
          rollback: {
            outcome: "incomplete",
            leftBehind: ["container of demo", "database role demo_writer"],
          },
        }}
      />,
    );
    expect(screen.getByText("The install failed")).toBeInTheDocument();
    expect(
      screen.getByText("It stopped while waiting for the services to become healthy."),
    ).toBeInTheDocument();
    expect(screen.getByText(/Service demo stopped while starting/)).toBeInTheDocument();
    expect(screen.getByText(/Undoing the changes did not finish/)).toBeInTheDocument();
    expect(screen.getByText("database role demo_writer")).toBeInTheDocument();
    expect(screen.queryByText("Everything it had changed was undone.")).toBeNull();
  });

  it("shows a job pending recovery as that, with what it left and the retry action", () => {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ExtensionInstallReviewDialog
          preview={previewWith()}
          {...props}
          job={{
            status: "recovering",
            jobId: "0193e4a0-0000-7000-8001-000000000001",
            failedStep: "health.wait",
            recovery: { leftBehind: ["database role demo_writer"], nextAttemptAt: null },
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByText(/Installing Demo extension/)).toBeNull();
    expect(screen.getByText("The change failed and is not undone yet")).toBeInTheDocument();
    expect(
      screen.getByText("It stopped while waiting for the services to become healthy."),
    ).toBeInTheDocument();
    expect(screen.getByText("database role demo_writer")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry recovery" })).toBeInTheDocument();
  });

  it("says a failed install undid what it changed only when its rollback completed", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith()}
        {...props}
        job={{
          status: "failed",
          failedStep: "start:demo",
          message: "boom",
          rollback: { outcome: "completed", leftStopped: ["demo"] },
        }}
      />,
    );
    expect(screen.getByText("It stopped while starting the services.")).toBeInTheDocument();
    expect(screen.getByText(/because they are no longer selected: demo/)).toBeInTheDocument();
  });

  it("never says it was undone when the rollback did not finish and names nothing left", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith()}
        {...props}
        job={{
          status: "failed",
          failedStep: "start:demo",
          message: "boom",
          rollback: { outcome: "incomplete", leftBehind: [] },
        }}
      />,
    );
    expect(screen.queryByText("Everything it had changed was undone.")).toBeNull();
    expect(screen.getByText(/what remains is not known/)).toBeInTheDocument();
  });

  it("says nothing about undoing when the job reports no rollback", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith()}
        {...props}
        job={{ status: "failed", failedStep: "start:demo", message: "boom", rollback: null }}
      />,
    );
    expect(screen.queryByText("Everything it had changed was undone.")).toBeNull();
    expect(screen.queryByText(/Undoing the changes did not finish/)).toBeNull();
  });
});

describe("what the review shows beside the grants", () => {
  it("warns when other installed extensions already provide a capability this one provides", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          providedCapabilities: [
            {
              capability: "road-conditions-feed",
              serviceIds: ["service-demo"],
              otherProviders: [
                { extensionId: "oc", serviceId: "oc-ingest" },
                { extensionId: "oc", serviceId: "oc-replica" },
                { extensionId: "feed", serviceId: "feed-relay" },
              ],
            },
            { capability: "other-capability", serviceIds: ["service-demo"], otherProviders: [] },
          ],
        })}
        // An extension missing from the installed list is named by its id.
        extensionNames={new Map([["oc", "OpenConditions"]])}
        {...props}
      />,
    );
    expect(
      screen.getByText(
        "Other installed extensions already provide road-conditions-feed: OpenConditions, feed. The platform reads one provider of a capability.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/other-capability/)).toBeNull();
  });

  it("names a single other provider in the singular", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          providedCapabilities: [
            {
              capability: "road-conditions-feed",
              serviceIds: ["service-demo"],
              otherProviders: [{ extensionId: "oc", serviceId: "oc-ingest" }],
            },
          ],
        })}
        extensionNames={new Map([["oc", "OpenConditions"]])}
        {...props}
      />,
    );
    expect(
      screen.getByText(
        "Another installed extension already provides road-conditions-feed: OpenConditions. The platform reads one provider of a capability.",
      ),
    ).toBeInTheDocument();
  });

  it("says nothing about other providers when the review names none", () => {
    render(<ExtensionInstallReviewDialog preview={previewWith()} {...props} />);
    expect(screen.queryByText(/already provides/)).toBeNull();
  });

  it("lists each integration with its id, its archive digest and its code", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          code: { backend: true, web: true },
          integrations: [
            { id: "conditions", sha256: "f".repeat(64), backend: true, web: true },
            { id: "labels", sha256: "1".repeat(64), backend: false, web: false },
          ],
        })}
        {...props}
      />,
    );
    const list = screen.getByRole("list", { name: "Integrations" });
    expect(within(list).getByText(/conditions/)).toHaveTextContent(
      `conditions · ${"f".repeat(12)} · server and browser code`,
    );
    expect(within(list).getByText(/labels/)).toHaveTextContent(`labels · ${"1".repeat(12)}`);
  });

  it("names where each setting goes", () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          settings: [
            setting("relayToken", {
              secret: true,
              targets: [
                { component: "service:demo", key: "RELAY_TOKEN" },
                { component: "integration:conditions", key: "relayToken" },
                { capability: "road-conditions-feed" },
              ],
            }),
          ],
        })}
        {...props}
      />,
    );
    expect(
      screen.getByText(
        "Goes to: service demo (RELAY_TOKEN), integration conditions (relayToken), the platform services that consume road-conditions-feed",
      ),
    ).toBeInTheDocument();
  });

  it("shows the rating's factors as text and each grant's identifier from the keyboard", async () => {
    render(
      <ExtensionInstallReviewDialog
        preview={previewWith({
          services: [
            service({
              grants: [grant("capability:NET_ADMIN")],
              securityRating: {
                ...rating,
                score: 4,
                factors: ["Adds NET_ADMIN"],
                factorDetails: [{ delta: -2, code: "hostGrants", params: { grants: "NET_ADMIN" } }],
              },
            }),
          ],
        })}
        {...props}
      />,
    );
    expect(screen.getByRole("list", { name: "Rating factors" })).toHaveTextContent(
      "Host-level grants: NET_ADMIN (−2)",
    );
    const line = screen.getByText("Hold the Linux capability NET_ADMIN");
    expect(line).toHaveAttribute("tabindex", "0");
    line.focus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("capability:NET_ADMIN");
  });

  it("starts a new review unacknowledged and empty", async () => {
    const community = (confirmation: string) =>
      previewWith({
        sourceTrust: "community",
        confirmation,
        settings: [setting("instanceId", { required: true })],
      });
    const { rerender } = render(
      <ExtensionInstallReviewDialog preview={community("a".repeat(64))} {...props} />,
    );
    await userEvent.click(screen.getByRole("checkbox", { name: /trust/i }));
    await userEvent.type(screen.getByRole("textbox", { name: /instanceId/ }), "maps.example.org");
    rerender(<ExtensionInstallReviewDialog preview={community("b".repeat(64))} {...props} />);
    expect(screen.getByRole("checkbox", { name: /trust/i })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: /instanceId/ })).toHaveValue("");
  });

  it("tells the store when a field is edited, so it can drop the last refusal", async () => {
    const onEdit = vi.fn();
    render(
      <ExtensionInstallReviewDialog
        preview={previewWithRequiredSetting("instanceId")}
        {...props}
        error="Setting instanceId was refused"
        fieldErrors={{ instanceId: "must be a host name" }}
        onEdit={onEdit}
      />,
    );
    await userEvent.type(screen.getByRole("textbox", { name: /instanceId/ }), "x");
    expect(onEdit).toHaveBeenCalled();
  });

  it("drops entered secrets once the request has been answered", async () => {
    const secretPreview = previewWith({
      settings: [setting("relayToken", { secret: true }), setting("instanceId")],
    });
    const { rerender } = render(
      <ExtensionInstallReviewDialog preview={secretPreview} {...props} />,
    );
    const secretField = () => screen.getByLabelText(/relayToken/);
    await userEvent.type(secretField(), "s3cr3t");
    await userEvent.type(screen.getByRole("textbox", { name: /instanceId/ }), "maps");
    rerender(<ExtensionInstallReviewDialog preview={secretPreview} {...props} busy />);
    rerender(<ExtensionInstallReviewDialog preview={secretPreview} {...props} busy={false} />);
    expect(secretField()).toHaveValue("");
    expect(screen.getByRole("textbox", { name: /instanceId/ })).toHaveValue("maps");
  });
});
