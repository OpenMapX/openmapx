import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extensionSchemaName,
  isComponentId,
  reservedIdError,
} from "@openmapx/extension-contracts/identifiers";
import { PLATFORM_VERSION, WEB_PLATFORM_VERSION } from "@openmapx/extension-contracts/platform";
import packageInfo from "../../package.json";

export type ExtensionShape = "provider" | "engine" | "overlay";

const ID_RULE =
  "Use at most 48 lowercase letters, digits and single hyphens, starting with a letter and ending with a letter or digit.";

/** A component id that also starts with a letter, so the derived schema name is a valid identifier. */
function assertScaffoldId(id: string, kind: "integration" | "service"): void {
  if (!isComponentId(id) || !/^[a-z]/.test(id))
    throw new Error(`Invalid ${kind} id "${id}". ${ID_RULE}`);
  const reserved = reservedIdError(id);
  if (reserved) throw new Error(reserved);
}

/**
 * Resolve the templates directory relative to the current file.
 * When bundled by tsup into dist/cli.js, we are one level below the package
 * root so we step up once. When running from source (src/commands/scaffold.ts)
 * we step up twice to reach the package root.
 */
function findTemplatesDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  // Try the dist layout (one level up from the file)
  const fromDist = resolve(currentDir, "..", "templates");
  if (existsSync(fromDist)) return fromDist;
  // Fall back to the source layout (two levels up from src/commands/)
  const fromSrc = resolve(currentDir, "..", "..", "templates");
  return fromSrc;
}

const TEMPLATES_DIR = findTemplatesDir();
const INTEGRATION_TEMPLATE_DIR = join(TEMPLATES_DIR, "integration");
const SERVICE_TEMPLATE_DIR = join(TEMPLATES_DIR, "service");

interface ScaffoldLocation {
  outDir?: string;
  directory?: string;
}

function scaffoldDirectory(id: string, location: ScaffoldLocation): string {
  if (location.outDir !== undefined && location.directory !== undefined) {
    throw new Error("Cannot combine --out and --directory.");
  }
  return location.directory === undefined
    ? join(location.outDir ?? process.cwd(), id)
    : resolve(location.directory);
}

function writeCodeLicense(directory: string): void {
  cpSync(join(TEMPLATES_DIR, "LICENSE.template"), join(directory, "LICENSE"));
}

function renderTemplateTree(dir: string, replacements: Readonly<Record<string, string>>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      renderTemplateTree(fullPath, replacements);
      continue;
    }
    if (!entry.isFile()) continue;
    let targetPath = fullPath;
    if (entry.name === "gitignore.template") {
      targetPath = join(dir, ".gitignore");
      renameSync(fullPath, targetPath);
    } else if (entry.name.endsWith(".template")) {
      targetPath = join(dir, entry.name.slice(0, -".template".length));
      renameSync(fullPath, targetPath);
    }
    const content = readFileSync(targetPath, "utf-8");
    let replaced = content;
    for (const [token, value] of Object.entries(replacements)) {
      replaced = replaced.replaceAll(token, value);
    }
    if (replaced !== content) {
      writeFileSync(targetPath, replaced, "utf-8");
    }
  }
}

export function scaffoldExtension(options: {
  shape: ExtensionShape;
  id: string;
  domain?: string;
  outDir?: string;
  directory?: string;
}): string {
  const { shape, id } = options;

  assertScaffoldId(id, "integration");

  if (shape === "engine" && !isComponentId(`${id}-engine`)) {
    throw new Error(
      "Engine integration ids must be at most 41 characters to leave room for -engine.",
    );
  }

  if (shape === "engine") assertScaffoldId(`${id}-engine`, "service");

  let domain: string;
  if (shape === "provider") {
    if (!options.domain || options.domain.trim().length === 0) {
      throw new Error(
        'The provider shape requires --domain <domain> (for example "--domain weather").',
      );
    }
    domain = options.domain.trim();
    if (!["weather", "geocoding", "knowledge"].includes(domain)) {
      throw new Error(
        `Unsupported provider domain "${domain}". Supported domains: weather, geocoding, knowledge.`,
      );
    }
  } else if (shape === "engine") {
    domain = "routing";
  } else {
    domain = "map-overlay";
  }

  const templateDir = join(TEMPLATES_DIR, shape);
  if (!existsSync(templateDir)) {
    throw new Error(`Template directory not found at ${templateDir}.`);
  }

  const destDir = scaffoldDirectory(id, options);
  if (existsSync(destDir)) {
    throw new Error(
      `Directory "${destDir}" already exists. Choose a different id or remove the existing directory.`,
    );
  }

  mkdirSync(destDir, { recursive: true });
  cpSync(templateDir, destDir, {
    recursive: true,
    filter: (path) => shape !== "provider" || path !== join(templateDir, "src"),
  });
  if (shape === "provider") {
    const metadata = domain === "weather" ? "provider-weather" : "provider-local";
    cpSync(join(TEMPLATES_DIR, metadata), destDir, { recursive: true });
    cpSync(join(templateDir, "src", domain), join(destDir, "src/backend"), { recursive: true });
  }
  writeCodeLicense(destDir);

  renderTemplateTree(destDir, {
    __ID__: id,
    __DOMAIN__: domain,
    __CLI_VERSION__: packageInfo.version,
    __SCHEMA__: extensionSchemaName(id),
    __SDK_RANGE__: `^${PLATFORM_VERSION}.0`,
    __WEB_SDK_RANGE__: `^${WEB_PLATFORM_VERSION}.0`,
  });

  return destDir;
}

export function scaffoldIntegration(
  opts: ScaffoldLocation & { id: string; domain?: string },
): string {
  const { id, domain } = opts;

  assertScaffoldId(id, "integration");

  const destDir = scaffoldDirectory(id, opts);
  if (existsSync(destDir)) {
    throw new Error(
      `Directory "${destDir}" already exists. Choose a different id or remove the existing directory.`,
    );
  }

  if (!existsSync(INTEGRATION_TEMPLATE_DIR)) {
    throw new Error(`Template directory not found at ${INTEGRATION_TEMPLATE_DIR}.`);
  }

  const domainToken = domain ?? "__DOMAIN__";
  if (domain !== undefined && !isComponentId(domain)) {
    throw new Error(`Invalid domain "${domain}". Use a lowercase domain slug.`);
  }

  mkdirSync(destDir, { recursive: true });
  cpSync(INTEGRATION_TEMPLATE_DIR, destDir, { recursive: true });
  writeCodeLicense(destDir);

  renderTemplateTree(destDir, {
    __ID__: id,
    __DOMAIN__: domainToken,
    __CLI_VERSION__: packageInfo.version,
  });

  return destDir;
}

export function scaffoldService(opts: { id: string; outDir: string }): string {
  const { id, outDir } = opts;

  assertScaffoldId(id, "service");

  const serviceTemplatePath = join(SERVICE_TEMPLATE_DIR, "service.json");
  if (!existsSync(serviceTemplatePath)) {
    throw new Error(`Service template not found at ${serviceTemplatePath}.`);
  }

  mkdirSync(outDir, { recursive: true });

  const destPath = join(outDir, "service.json");
  if (existsSync(destPath)) {
    throw new Error(
      `"${destPath}" already exists. Remove it first or choose a different output directory.`,
    );
  }

  const content = readFileSync(serviceTemplatePath, "utf-8");
  const replaced = content.replaceAll("__ID__", id);
  try {
    writeFileSync(destPath, replaced, { encoding: "utf-8", flag: "wx" });
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "EEXIST"
    ) {
      throw error;
    }
    throw new Error(
      `"${destPath}" already exists. Remove it first or choose a different output directory.`,
    );
  }

  return destPath;
}
