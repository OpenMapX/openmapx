/** Lines read from one robots.txt. RFC 9309 asks parsers for at least 500 KiB, not for endless rules. */
const MAX_LINES = 5_000;

interface Rule {
  allow: boolean;
  path: string;
}

/**
 * True when `path` starts with what `pattern` describes. `*` stands for any
 * characters and a final `$` for the end of the path. The pattern comes from an
 * arbitrary website, so every part is searched for once, without backtracking.
 */
function matches(pattern: string, path: string): boolean {
  const atEnd = pattern.endsWith("$");
  const parts = (atEnd ? pattern.slice(0, -1) : pattern).split("*");
  const [first = "", ...rest] = parts;
  if (!path.startsWith(first)) return false;
  let from = first.length;
  const last = rest.pop();
  for (const part of rest) {
    const index = path.indexOf(part, from);
    if (index === -1) return false;
    from = index + part.length;
  }
  if (last === undefined) return !atEnd || path.length === from;
  return atEnd
    ? path.length - last.length >= from && path.endsWith(last)
    : path.indexOf(last, from) !== -1;
}

/**
 * Whether a robots.txt lets `productToken` read `path` (RFC 9309). The groups
 * naming the product apply; without one the `*` groups do. The longest matching
 * rule decides and `Allow` wins a tie.
 */
export function robotsAllow(robots: string, productToken: string, path: string): boolean {
  const own: Rule[] = [];
  const everyone: Rule[] = [];
  const product = productToken.toLowerCase();
  let agents: string[] = [];
  let inRules = false;
  let namesProduct = false;
  for (const raw of robots.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/, MAX_LINES)) {
    const line = raw.split("#", 1)[0] ?? "";
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      // Consecutive User-agent lines share one group; one after a rule starts the next.
      if (inRules) agents = [];
      inRules = false;
      // A site may write our name with the version, such as "Open-MapX/1.0".
      const agent = value.split("/", 1)[0]?.trim().toLowerCase() ?? "";
      agents.push(agent);
      if (agent === product) namesProduct = true;
    } else if (key === "allow" || key === "disallow") {
      inRules = true;
      // An empty rule matches nothing: "Disallow:" allows the whole site.
      if (!value) continue;
      const rule = { allow: key === "allow", path: value };
      if (agents.includes(product)) own.push(rule);
      if (agents.includes("*")) everyone.push(rule);
    }
  }
  let best: Rule | undefined;
  for (const rule of namesProduct ? own : everyone) {
    if (!matches(rule.path, path)) continue;
    if (
      !best ||
      rule.path.length > best.path.length ||
      (rule.path.length === best.path.length && rule.allow)
    )
      best = rule;
  }
  return best?.allow ?? true;
}
