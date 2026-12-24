import { describe, expect, it } from "vitest";
import { isGrantId } from "./grants";
import { deriveGrants, describeGrants, hostPathProblems, missingGrants } from "./service-grants";
import { ALLOWED_CAPS } from "./service-policy";
import type { ServiceManifest } from "./service-types";

const base: ServiceManifest = {
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  platform: "1.0",
  quality: "community",
  container: {
    image: "ghcr.io/example/demo",
    tag: "1.0.0",
    digest: `sha256:${"a".repeat(64)}`,
    memory: "512m",
  },
};

const gpu = { driver: "nvidia", count: "all" as const, capabilities: ["gpu"] };

function community(overrides: Partial<ServiceManifest>): ServiceManifest {
  return { ...base, ...overrides };
}

describe("service grants", () => {
  it("derives nothing from a default container", () => {
    expect(deriveGrants(community({}))).toEqual([]);
  });

  it("requires a separate grant for every allowed Linux capability", () => {
    const capAdd = [...ALLOWED_CAPS].sort();
    const manifest = community({ container: { ...base.container, capAdd } });
    expect(describeGrants(manifest).map(({ id, subject }) => [id, subject])).toEqual(
      capAdd.map((name) => [`capability:${name}`, name]),
    );
    expect(missingGrants(manifest, ["capability:CHOWN"])).toHaveLength(capAdd.length - 1);
  });

  it("derives every grant kind, sorted by id", () => {
    const manifest = community({
      container: {
        ...base.container,
        capAdd: ["NET_ADMIN", "CHOWN"],
        devices: ["/dev/ttyUSB0"],
        gpu: { driver: "nvidia", count: "all", capabilities: ["gpu"] },
        privileged: true,
        logging: { driver: "syslog" },
      },
      consumes: [
        { type: "osm-pbf", mountAt: "/osm", readOnly: true },
        { type: "osm-pbf", instance: "europe", mountAt: "/europe" },
      ],
      requests: {
        hostPaths: [
          { source: "/srv/media", target: "/media", readOnly: true },
          { source: "/srv/out", target: "/out", readOnly: false },
        ],
        platformServices: ["postgis"],
        reachableByPlatform: true,
        peerServices: true,
        database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
      },
    });
    expect(describeGrants(manifest).map((grant) => [grant.id, grant.risk])).toEqual([
      ["capability:CHOWN", "elevated"],
      ["capability:NET_ADMIN", "host"],
      ["database-role:demo_writer", "elevated"],
      ["device:/dev/ttyUSB0", "host"],
      ["gpu", "elevated"],
      ["host-path:/srv/media:ro", "elevated"],
      ["host-path:/srv/out:rw", "host"],
      ["logging", "elevated"],
      ["peer-services", "elevated"],
      ["platform-data:osm-pbf", "elevated"],
      ["platform-service:postgis", "elevated"],
      ["privileged", "host"],
      ["reachable-by-platform", "elevated"],
    ]);
    expect(deriveGrants(manifest)).toEqual(describeGrants(manifest).map((grant) => grant.id));
    for (const id of deriveGrants(manifest)) expect(isGrantId(id), id).toBe(true);
  });

  it("names the kind and subject of each grant once", () => {
    const manifest = community({
      container: { ...base.container, capAdd: ["CHOWN", "CHOWN"], devices: ["/dev/ttyUSB0"] },
    });
    expect(describeGrants(manifest)).toEqual([
      { id: "capability:CHOWN", kind: "capability", subject: "CHOWN", risk: "elevated" },
      { id: "device:/dev/ttyUSB0", kind: "device", subject: "/dev/ttyUSB0", risk: "host" },
    ]);
  });

  it("derives host-network", () => {
    expect(
      deriveGrants(community({ container: { ...base.container, networkMode: "host" } })),
    ).toEqual(["host-network"]);
  });

  it("reports the derived grants that were not approved", () => {
    const manifest = community({ container: { ...base.container, privileged: true, gpu: gpu } });
    expect(missingGrants(manifest, ["gpu"])).toEqual(["privileged"]);
    expect(missingGrants(manifest, ["gpu", "privileged", "logging"])).toEqual([]);
  });

  it.each([
    "/",
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/var/run",
    "/var",
    "/var/lib",
    "/var/lib/docker/volumes",
    "/var/lib/containerd",
    "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs",
    "/root",
    "/root/.docker",
    "/root/.docker/config.json",
    "/etc/docker",
    "/etc",
    "/proc/1",
    "/sys",
    "/dev/sda",
    "/home/op/.docker",
    "/srv/x/docker.sock",
    "relative/path",
    "/srv/../etc",
    "/srv//media",
    "/srv/media/",
    "/srv/a:b",
    "/srv/$HOME",
    "/srv/a b",
  ])("refuses host path %s", (source) => {
    expect(hostPathProblems(source)).not.toEqual([]);
  });

  it("refuses a directory that contains the Docker credentials or the container store", () => {
    expect(hostPathProblems("/root")).toContain("overlaps /root/.docker");
    expect(hostPathProblems("/var/lib")).toEqual([
      "overlaps /var/lib/docker",
      "overlaps /var/lib/containerd",
    ]);
  });

  it.each(["/srv/media", "/mnt/tracks", "/etc/localtime", "/home/op/data", "/rooted"])(
    "accepts host path %s",
    (source) => {
      expect(hostPathProblems(source)).toEqual([]);
    },
  );
});
