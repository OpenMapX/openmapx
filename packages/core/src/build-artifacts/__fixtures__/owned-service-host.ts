import { chmodSync,mkdirSync,mkdtempSync,realpathSync,readFileSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { provisionControlDirectories } from "../private-records";
export async function ownedServiceHost(options:{region?:string; selectedRoots?:string[];capabilities?:Record<string,string[]>;resources?:Record<string,{memory?:string;cpus?:string}>;schemas?:Record<string,Record<string,unknown>>;withHardlinks?:boolean;withCoordinator?:boolean;extraServiceIds?:string[]}) {
  const withCoordinator = options.withHardlinks || options.withCoordinator;
  // Compose labels use the canonical -f path on every recreation, including
  // hosts where the system temporary directory has a symlinked ancestor.
  const cleanupRoot = mkdtempSync(join(realpathSync(tmpdir()), "openmapx-owned-"));
  const root=cleanupRoot;
  mkdirSync(root,{recursive:true,mode:0o755});
  chmodSync(root, 0o755);
  const infraDir = join(root, "infra/docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(infraDir, ".env"), `UID=${process.geteuid?.() ?? 0}\nGID=${process.getegid?.() ?? 0}\n${options.region ? `OPENMAPX_REGION=${options.region}\n`:""}`, { mode: 0o600 });
  mkdirSync(join(infraDir, "data"), {mode:0o755});
  mkdirSync(join(root, "services"), { mode: 0o755 });
  mkdirSync(join(root, "custom_integrations"), { mode: 0o755 });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n", { mode: 0o644 });
  const loaded: services.LoadedService[] = ([
    "motis",
    "api",
    "traefik",
    "postgis",
    "redis",
    ...(withCoordinator ? ["data-manager"] : []),
    ...(options.extraServiceIds ?? []),
  ]).map((id) => ({
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      ...(options.capabilities?.[id]?{provides:options.capabilities[id]}:{}),
      ...(options.schemas?.[id]?{configSchema:options.schemas[id]}:{}),
      container:{...options.resources?.[id],...(options.capabilities?.[id]?{expose:[8080]}:{}),image:`example/${id}`,tag:"1"},
      ...(options.withHardlinks && id === "motis" ? {
        produces: [{ type: "osm-pbf", sourceDir: "data/source-osm" }],
        consumes: [{ type: "osm-pbf", mountAt: "/input", readOnly: true, required: true }],
      } : {}),
    },
    directory: join(root, "services", id),
    enabled: true,
    isBuiltIn: true,
  }));
  for (const service of loaded) {
    mkdirSync(service.directory, { recursive: true, mode: 0o755 });
    writeFileSync(join(service.directory, "service.json"), JSON.stringify(service.manifest), { mode: 0o644 });
  }
  // Selecting Traefik requires its actual release-owned static configuration.
  // Seed source bytes before authority capture and generation validation.
  const traefikConfig = join(root, "services", "traefik", "config");
  mkdirSync(traefikConfig, { recursive: true, mode: 0o755 });
  writeFileSync(
    join(traefikConfig, "traefik.yml"),
    readFileSync(new URL("../../../../../services/traefik/config/traefik.yml", import.meta.url)),
    { mode: 0o644 },
  );
  const initial = await services.commitConfigurationGeneration({
    infraDir,
    services: loaded,
    input: {
      domain: "example.test",
      selectedRoots: options.selectedRoots ?? [...(withCoordinator ? ["data-manager", "motis"] : ["motis"]),...(options.extraServiceIds??[])],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    ownedServiceGenerations: [],
    // The host's one local image, recorded as the CLI records what is present.
    imageIds: async (references) =>
      Object.fromEntries(Object.keys(references).map((id) => [id, `sha256:${"b".repeat(64)}`])),
  });
  services.writeServiceSelectionFile(infraDir, options.selectedRoots ?? [...(withCoordinator ? ["data-manager", "motis"] : ["motis"]),...(options.extraServiceIds??[])]);
provisionControlDirectories(infraDir);
return {loaded,initial,infraDir,root,cleanupRoot};
}
