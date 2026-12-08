// Repairs the schema.ts that `drizzle-kit pull` writes, so it type-checks.
//
// drizzle-kit pull emits three things that TypeScript rejects:
//
//  1. Columns whose database type it cannot parse (citext, ltree, vector, ...)
//     come out as `unknown("col")` after a `// TODO: failed to parse database
//     type '<type>'` comment. `unknown` is not a value, so tsc fails (TS2693).
//     Each one becomes a customType builder defined at the top of the file.
//
//  2. Tables whose foreign keys form a cycle (a table that references itself,
//     or templates <-> template_versions) get implicit `any` types (TS7022,
//     TS7024). For tables in a cycle, the extra-config callback is annotated
//     `(table): PgTableExtraConfigValue[] => [` and in-cycle
//     `.references(() => X.col)` become `.references((): AnyPgColumn => X.col)`.
//
//  3. A text column with an empty-string default (DEFAULT '') is written as
//     `.default(')`, an unterminated string (TS1002): drizzle-kit's
//     unescapeSingleQuotes turns the SQL literal '' into a single quote.
//     It becomes `.default('')`.
//
// Column names, types, constraints and SQL are never changed. Running the
// repair twice leaves the file byte-identical.

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { spawnSync } from "child_process";

const TODO_RE = /^\s*\/\/ TODO: failed to parse database type '([^']+)'\s*$/;
const UNKNOWN_CALL_RE = /\bunknown\(/;
const PG_CORE_IMPORT_RE = /import \{([^}]*)\} from "drizzle-orm\/pg-core";?/;
const BUILDER_MARKER = "// Added by qb-db-pull: column types drizzle-kit cannot parse.";

export class SchemaRepairError extends Error {}

// citext -> qbCitext, public.ltree -> qbPublicLtree, vector(1536) -> qbVector1536
export function builderName(dbType) {
  const words = dbType.split(/[^A-Za-z0-9]+/).filter(Boolean);
  return "qb" + words.map((w) => w[0].toUpperCase() + w.slice(1)).join("");
}

function replaceUnknownColumns(src, counts) {
  const lines = src.split("\n");
  const out = [];
  const types = new Map(); // builder name -> database type
  for (let i = 0; i < lines.length; i++) {
    const todo = TODO_RE.exec(lines[i]);
    const next = lines[i + 1] ?? "";
    if (todo && UNKNOWN_CALL_RE.test(next)) {
      const dbType = todo[1];
      const name = builderName(dbType);
      types.set(name, dbType);
      out.push(next.replace(UNKNOWN_CALL_RE, `${name}(`));
      counts.unknownColumns++;
      i++;
      continue;
    }
    out.push(lines[i]);
  }
  const result = out.join("\n");
  const leftover = result.split("\n").findIndex((l) => UNKNOWN_CALL_RE.test(l) && !l.trim().startsWith("//"));
  if (leftover !== -1) {
    throw new SchemaRepairError(
      `'unknown(' remains at line ${leftover + 1} with no type comment: ${result.split("\n")[leftover].trim()}`
    );
  }
  return { out: result, types };
}

function addBuilders(src, types, counts) {
  // Builders from an earlier run are kept; only missing ones are added.
  const missing = [...types].filter(([name]) => !new RegExp(`^const ${name} = customType`, "m").test(src));
  if (missing.length === 0) return src;
  const defs = missing
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, dbType]) =>
      `const ${name} = customType<{ data: string; driverData: string }>({ dataType() { return ${JSON.stringify(dbType)}; } });`
    );
  counts.buildersAdded += defs.length;
  if (src.includes(BUILDER_MARKER)) {
    return src.replace(BUILDER_MARKER, `${BUILDER_MARKER}\n${defs.join("\n")}`);
  }
  // After the last top-level import.
  const imports = [...src.matchAll(/^import [^\n]*$/gm)];
  const at = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].length : 0;
  return `${src.slice(0, at)}\n\n${BUILDER_MARKER}\n${defs.join("\n")}${src.slice(at)}`;
}

function tableBlocks(src) {
  const starts = [...src.matchAll(/^export const (\w+) = pgTable\(/gm)].map((m) => ({ name: m[1], start: m.index }));
  return starts.map((s) => {
    const r = /^export const /gm;
    r.lastIndex = s.start + 1;
    const n = r.exec(src);
    return { ...s, end: n ? n.index : src.length };
  });
}

function referencedTables(block, names) {
  const refs = new Set();
  for (const m of block.matchAll(/foreignColumns:\s*\[([^\]]*)\]/g)) {
    for (const c of m[1].matchAll(/(\w+)\.\w+/g)) if (names.has(c[1])) refs.add(c[1]);
  }
  for (const m of block.matchAll(/\.references\(\(\)(?:\s*:\s*AnyPgColumn)?\s*=>\s*(\w+)\./g)) {
    if (names.has(m[1])) refs.add(m[1]);
  }
  return refs;
}

// Tarjan's algorithm: table name -> component id, for tables in a cycle only.
function cycles(graph) {
  let index = 0;
  let compId = 0;
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const comp = new Map();
  const visit = (v) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), idx.get(w)));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const members = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        members.push(w);
      } while (w !== v);
      if (members.length > 1 || graph.get(v)?.has(v)) {
        for (const m of members) comp.set(m, compId);
        compId++;
      }
    }
  };
  for (const v of [...graph.keys()].sort()) if (!idx.has(v)) visit(v);
  return comp;
}

function annotateCycles(src, counts) {
  const blocks = tableBlocks(src);
  const names = new Set(blocks.map((b) => b.name));
  const graph = new Map(blocks.map((b) => [b.name, referencedTables(src.slice(b.start, b.end), names)]));
  const comp = cycles(graph);
  let out = "";
  let cursor = 0;
  for (const b of blocks) {
    out += src.slice(cursor, b.start);
    let block = src.slice(b.start, b.end);
    const mine = comp.get(b.name);
    if (mine !== undefined) {
      block = block.replace(/\},\s*\((\w+)\)\s*=>\s*\[/, (_m, p) => {
        counts.cycleCallbacksTyped++;
        return `}, (${p}): PgTableExtraConfigValue[] => [`;
      });
      block = block.replace(/\.references\(\(\)\s*=>\s*(\w+)\./g, (m, target) => {
        if (comp.get(target) !== mine) return m;
        counts.cycleReferencesTyped++;
        return `.references((): AnyPgColumn => ${target}.`;
      });
    }
    out += block;
    cursor = b.end;
  }
  return out + src.slice(cursor);
}

function ensurePgCoreImports(src, counts) {
  const wanted = [];
  if (/^const \w+ = customType</m.test(src)) wanted.push("customType");
  if (/\):\s*PgTableExtraConfigValue\[\]\s*=>/.test(src)) wanted.push("type PgTableExtraConfigValue");
  if (/\(\):\s*AnyPgColumn\s*=>/.test(src)) wanted.push("type AnyPgColumn");
  if (wanted.length === 0) return src;
  const m = PG_CORE_IMPORT_RE.exec(src);
  if (!m) throw new SchemaRepairError(`no drizzle-orm/pg-core import found; cannot add ${wanted.join(", ")}`);
  const specs = m[1].split(",").map((s) => s.trim()).filter(Boolean);
  const have = new Set(specs.map((s) => s.replace(/^type\s+/, "")));
  const missing = wanted.filter((w) => !have.has(w.replace(/^type\s+/, "")));
  if (missing.length === 0) return src;
  counts.importsAdded += missing.length;
  const semi = m[0].endsWith(";") ? ";" : "";
  return src.replace(m[0], `import { ${[...specs, ...missing].join(", ")} } from "drizzle-orm/pg-core"${semi}`);
}

// `.default(')` is never valid TypeScript, so this cannot touch a real default.
// The lookahead leaves a real ")" default, written `.default(')')`, alone.
const EMPTY_DEFAULT_RE = /\.default\('\)(?!')/g;

function fixEmptyStringDefaults(src, counts) {
  return src.replace(EMPTY_DEFAULT_RE, () => {
    counts.emptyStringDefaults += 1;
    return ".default('')";
  });
}

export function repairSchemaSource(src) {
  const counts = { emptyStringDefaults: 0, unknownColumns: 0, buildersAdded: 0, cycleCallbacksTyped: 0, cycleReferencesTyped: 0, importsAdded: 0 };
  const step1 = replaceUnknownColumns(fixEmptyStringDefaults(src, counts), counts);
  let out = addBuilders(step1.out, step1.types, counts);
  out = annotateCycles(out, counts);
  out = ensurePgCoreImports(out, counts);
  return { out, counts, changed: out !== src };
}

// Where drizzle-kit wrote schema.ts: the config's `out`, resolved from the
// directory drizzle-kit ran in.
export function findSchemaPath(projectRoot, configPath) {
  if (process.env.DB_PULL_SCHEMA_PATH) return resolve(projectRoot, process.env.DB_PULL_SCHEMA_PATH);
  try {
    const m = /\bout\s*:\s*["'`]([^"'`]+)["'`]/.exec(readFileSync(configPath, "utf8"));
    if (m) return resolve(projectRoot, m[1], "schema.ts");
  } catch {}
  for (const c of ["backend/src/db/schema.ts", "src/db/schema.ts"]) {
    if (existsSync(join(projectRoot, c))) return join(projectRoot, c);
  }
  return null;
}

// An app can add its own repair as a `schema:fix` script in backend/package.json
// or package.json. It runs after the built-in repair, with the schema path as
// its argument. QB_DB_PULL_SKIP_APP_FIX=1 skips it.
function runAppFix(projectRoot, schemaPath) {
  if (process.env.QB_DB_PULL_SKIP_APP_FIX === "1") return false;
  for (const dir of [join(projectRoot, "backend"), projectRoot]) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (!pkg.scripts?.["schema:fix"]) continue;
    console.log(`Running the app's schema:fix script in ${dir} ...`);
    const r = spawnSync("npm", ["run", "--silent", "schema:fix", "--", schemaPath], {
      cwd: dir,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (r.status !== 0) {
      throw new SchemaRepairError(`the app's schema:fix script failed (exit ${r.status ?? r.signal}) in ${dir}`);
    }
    return true;
  }
  return false;
}

export function repairPulledSchema({ projectRoot, configPath }) {
  const schemaPath = findSchemaPath(projectRoot, configPath);
  if (!schemaPath || !existsSync(schemaPath)) {
    console.log("Schema repair skipped: schema.ts not found.");
    return { schemaPath, skipped: true };
  }
  const src = readFileSync(schemaPath, "utf8");
  const { out, counts, changed } = repairSchemaSource(src);
  if (changed) writeFileSync(schemaPath, out, "utf8");
  const summary = Object.entries(counts).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(", ");
  console.log(`Schema repair: ${changed ? summary : "nothing to fix"} (${schemaPath})`);
  const appFixRan = runAppFix(projectRoot, schemaPath);
  // The app's script must not bring back what the build rejects.
  const final = readFileSync(schemaPath, "utf8");
  const bad = final.split("\n").findIndex((l) => UNKNOWN_CALL_RE.test(l) && !l.trim().startsWith("//"));
  if (bad !== -1) {
    throw new SchemaRepairError(`schema.ts still has 'unknown(' at line ${bad + 1} after repair`);
  }
  return { schemaPath, counts, changed, appFixRan };
}
