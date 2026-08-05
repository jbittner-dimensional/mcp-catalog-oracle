// Validate every catalog entry against obot's MCPServerCatalogEntryManifest.
//   node scripts/validate.mjs
// Field names and runtime values are taken from obot's apiclient/types/mcpserver.go, so a typo here is
// caught in CI rather than showing up as an entry that silently fails to register.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "../..");
const REQUIRED = ["name", "entryKey", "serverUserType", "shortDescription", "description", "icon", "runtime"];
const RUNTIMES = { uvx: "uvxConfig", npx: "npxConfig", containerized: "containerizedConfig", remote: "remoteConfig", composite: "compositeConfig" };
const USER_TYPES = ["singleUser", "multiUser"];
// a value under any of these names is a credential; obot must be told to store it as one
const SECRETISH = /(password|secret|token|api_?key|connection_?string|credential|private_?key)/i;

// Minimal YAML reader: enough for this catalog's shape (scalars, block scalars, nested maps, lists of
// maps). Avoids adding a dependency to a repo whose whole job is holding config files.
function parseYaml(src) {
  const lines = src.split("\n");
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^\s*/)[0].length;
    let line = raw.trim();
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].node;

    if (line.startsWith("- ")) {                                  // list item
      const item = line.slice(2).trim();
      const arr = Array.isArray(parent) ? parent : null;
      if (!arr) continue;
      const m = item.match(/^([\w.-]+):\s*(.*)$/);
      if (m) {
        const obj = {};
        if (m[2] !== "") obj[m[1]] = scalar(m[2]);
        else { obj[m[1]] = {}; }
        arr.push(obj);
        stack.push({ indent, node: obj });
      } else arr.push(scalar(item));
      continue;
    }

    const m = line.match(/^([\w.-]+):\s*(.*)$/);
    if (!m) continue;
    const [, key, rest] = m;
    if (rest === "|" || rest === ">" || rest === "|-") {            // block scalar — consume it
      let buf = [];
      const base = indent;
      while (i + 1 < lines.length && (lines[i + 1].trim() === "" || lines[i + 1].match(/^\s*/)[0].length > base)) {
        buf.push(lines[++i]);
      }
      parent[key] = buf.join("\n");
      continue;
    }
    if (rest === "") {                                             // nested map or list
      const nextReal = lines.slice(i + 1).find((l) => l.trim() && !/^\s*#/.test(l));
      const child = nextReal && nextReal.trim().startsWith("- ") ? [] : {};
      parent[key] = child;
      stack.push({ indent, node: child });
      continue;
    }
    parent[key] = scalar(rest);
  }
  return root;
}
const scalar = (v) => {
  const s = v.replace(/\s+#.*$/, "").trim().replace(/^["'](.*)["']$/, "$1");
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
};

// Mirror obot's loader (pkg/controller/handlers/mcpcatalog/mcpcatalog.go): it walks the WHOLE repo,
// skipping only .git, and parses every *.json / *.yaml / *.yml as a catalog entry unless the path matches
// a pattern in .ignoreobotcatalogs. Checking only the root would miss exactly the failure this repo hit —
// a CI workflow at .github/workflows/*.yml being read as an entry with no runtime, which aborts the sync.
const CATALOG_EXT = /\.(json|ya?ml)$/i;
const ignorePatterns = fs.existsSync(path.join(ROOT, ".ignoreobotcatalogs"))
  ? fs.readFileSync(path.join(ROOT, ".ignoreobotcatalogs"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  : [];
// filepath.Match semantics: '*' does not cross '/', so ".github/*" matches ".github/workflows" (a dir,
// pruned) but not a deeper file directly — pruning the directory is what removes its contents.
const matches = (pattern, rel) => {
  const rx = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
  return rx.test(rel);
};
const ignored = (rel) => ignorePatterns.some((p) => matches(p, rel) || rel.split("/").some((_, i, a) => matches(p, a.slice(0, i + 1).join("/"))));

const walk = (dir, acc = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    const rel = path.relative(ROOT, abs).split(path.sep).join("/");
    if (e.isDirectory()) { if (rel !== ".git" && !ignored(rel)) walk(abs, acc); continue; }
    if (CATALOG_EXT.test(e.name) && !ignored(rel)) acc.push(rel);
  }
  return acc;
};

const files = walk(ROOT);
if (!files.length) { console.error("no catalog entries found — obot would sync an empty catalog"); process.exit(1); }

let errors = 0;
const keys = new Map();
for (const file of files) {
  const problems = [];
  let doc;
  try { doc = parseYaml(fs.readFileSync(path.join(ROOT, file), "utf8")); }
  catch (e) { problems.push(`unparseable: ${e.message}`); doc = {}; }

  for (const f of REQUIRED) if (doc[f] === undefined || doc[f] === "") problems.push(`missing required field: ${f}`);
  if (doc.serverUserType && !USER_TYPES.includes(doc.serverUserType))
    problems.push(`serverUserType must be one of ${USER_TYPES.join(" | ")} (got "${doc.serverUserType}")`);

  const cfgKey = RUNTIMES[doc.runtime];
  if (doc.runtime && !cfgKey) problems.push(`unknown runtime "${doc.runtime}" — expected ${Object.keys(RUNTIMES).join(" | ")}`);
  if (cfgKey && !doc[cfgKey]) problems.push(`runtime is "${doc.runtime}" but ${cfgKey} is missing`);
  for (const [rt, k] of Object.entries(RUNTIMES))
    if (k !== cfgKey && doc[k]) problems.push(`${k} present but runtime is "${doc.runtime}" (only one runtime block allowed)`);
  if (doc.runtime === "uvx" && doc.uvxConfig && !doc.uvxConfig.package) problems.push("uvxConfig.package is required");
  if (doc.runtime === "npx" && doc.npxConfig && !doc.npxConfig.package) problems.push("npxConfig.package is required");
  if (doc.runtime === "containerized" && doc.containerizedConfig) {
    for (const k of ["image", "port", "path"]) if (!doc.containerizedConfig[k]) problems.push(`containerizedConfig.${k} is required`);
  }
  if (doc.runtime === "remote" && doc.remoteConfig && !doc.remoteConfig.url && !doc.remoteConfig.hostname)
    problems.push("remoteConfig needs url or hostname");

  if (doc.icon && !/^https?:\/\//.test(String(doc.icon))) problems.push("icon must be an absolute URL");

  for (const e of doc.env ?? []) {
    for (const k of ["key", "name", "description"]) if (!e[k]) problems.push(`env entry missing ${k}`);
    if (e.key && SECRETISH.test(e.key) && e.sensitive !== true)
      problems.push(`env ${e.key} looks like a credential but is not marked sensitive: true`);
  }

  if (doc.entryKey) {
    if (keys.has(doc.entryKey)) problems.push(`duplicate entryKey "${doc.entryKey}" (also in ${keys.get(doc.entryKey)})`);
    keys.set(doc.entryKey, file);
  }

  if (problems.length) { errors += problems.length; console.log(`FAIL ${file}`); for (const p of problems) console.log(`       ${p}`); }
  else console.log(`ok   ${file}  (${doc.runtime}, ${(doc.toolPreview ?? []).length} tools, ${(doc.env ?? []).length} env)`);
}

console.log(`\n${files.length} entr${files.length === 1 ? "y" : "ies"} · ${errors} problem${errors === 1 ? "" : "s"}`);
process.exit(errors ? 1 : 0);
