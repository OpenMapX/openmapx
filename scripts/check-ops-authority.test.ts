import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findAuthorityViolations } from "./check-ops-authority";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Mount = { source: string; target?: string; readOnly?: boolean };

/** A checkout holding only the given manifests. */
function checkout(manifests: Record<string, Mount[]>): string {
  const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
  roots.push(root);
  for (const [id, mounts] of Object.entries(manifests)) {
    mkdirSync(join(root, "services", id), { recursive: true });
    writeFileSync(
      join(root, "services", id, "service.json"),
      JSON.stringify({
        id,
        bindMounts: mounts.map((mount) => ({ target: `/mnt/${id}`, ...mount })),
      }),
    );
  }
  return root;
}

const violationsFor = (root: string) =>
  findAuthorityViolations(root).map((violation) => violation.detail);

it.each(["erasure", "runtime"])("limits writable API %s state to its dedicated mount", (name) => {
  const source = `@infra:state/api/${name}`;
  const target = `/var/lib/openmapx/${name}`;
  const mount = { source, target, readOnly: false };
  expect(violationsFor(checkout({ api: [mount] }))).toEqual([]);
  expect(
    violationsFor(
      checkout({
        api: [
          { ...mount, target: "/wrong" },
          { ...mount, source: "@infra:state/api" },
        ],
        "data-manager": [mount],
      }),
    ),
  ).toEqual([
    `service "api" mounts protected host state (${source})`,
    'service "api" mounts protected host state (@infra:state/api)',
    `service "data-manager" mounts protected host state (${source})`,
  ]);
});

const UPDATE_STATUS = "@infra:state/web";
const webWithMount = ({ readOnly }: { readOnly: boolean }) =>
  checkout({
    web: [{ source: UPDATE_STATUS, target: "/var/lib/openmapx/update-status", readOnly }],
  });

describe("the update status mount", () => {
  it("allows the read-only state/web mount on web and refuses a writable one", () => {
    expect(violationsFor(webWithMount({ readOnly: true }))).toEqual([]);
    expect(violationsFor(webWithMount({ readOnly: false }))).toEqual([
      `service "web" mounts protected host state (${UPDATE_STATUS})`,
    ]);
  });

  it("refuses the update status directory to every other service", () => {
    expect(violationsFor(checkout({ api: [{ source: UPDATE_STATUS, readOnly: true }] }))).toEqual([
      `service "api" mounts protected host state (${UPDATE_STATUS})`,
    ]);
  });

  it("refuses web anything wider or beside it in the state directory", () => {
    const wider = "@infra:state";
    const beside = "@infra:state/web-other";
    const below = "@infra:state/web/update-status.json";
    expect(
      violationsFor(
        checkout({
          web: [
            { source: wider, readOnly: true },
            { source: beside, readOnly: true },
            { source: below, readOnly: true },
          ],
        }),
      ),
    ).toEqual([
      `service "web" mounts protected host state (${wider})`,
      `service "web" mounts protected host state (${beside})`,
      `service "web" mounts protected host state (${below})`,
    ]);
  });

  it("passes the checkout's own web manifest", () => {
    expect(
      findAuthorityViolations().filter(
        (violation) => violation.file === "services/web/service.json",
      ),
    ).toEqual([]);
  });

  it("scans unrelated Pods directories while skipping apps/mobile/ios/Pods", () => {
    const root = checkout({});
    mkdirSync(join(root, "apps", "api", "src", "Pods"), { recursive: true });
    writeFileSync(
      join(root, "apps", "api", "src", "Pods", "leak.ts"),
      'import { execFileSync } from "node:child_process";\nexecFileSync("docker", ["ps"]);\n',
    );
    mkdirSync(join(root, "apps", "mobile", "ios", "Pods"), { recursive: true });
    writeFileSync(
      join(root, "apps", "mobile", "ios", "Pods", "ignored.ts"),
      'import { execFileSync } from "node:child_process";\nexecFileSync("docker", ["ps"]);\n',
    );

    expect(findAuthorityViolations(root)).toEqual([
      {
        file: join("apps", "api", "src", "Pods", "leak.ts"),
        detail: "invokes the Docker CLI directly",
      },
    ]);
  });
});
