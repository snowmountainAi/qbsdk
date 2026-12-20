#!/usr/bin/env node
// Deploy and inspect an AWS-template app (react-hono-aws-ts-postgres-v8) in a
// QwikBuild install on AWS.
//
// The sandbox holds no deploy credentials. `server` packs backend/, shared/ and
// the root package.json and sends them to AgentQ, which builds the image with
// CodeBuild and rolls out the app's ECS Fargate service. The app is served at
// https://<slug>.apps.<domain>; /api/* goes to the backend with /api removed.
// `frontend` builds the frontend pointing at /api and publishes it the usual
// way (qb-deploy-frontend --full). `status` and `logs` read the backend.
//
// Usage:
//   npx qb-deploy-aws server
//   npx qb-deploy-aws frontend
//   npx qb-deploy-aws crons            (also done by every server deploy)
//   npx qb-deploy-aws status
//   npx qb-deploy-aws logs [--since 1h] [--limit 200] [--build <id>]
//   npx qb-deploy-aws help
//
// Tiers: --tier (or QB_TIER) is production (the default), dev or staging. A tier
// deploy goes to the app's own environment (<slug>--dev / <slug>--staging) once the
// app has environments; AgentQ refuses it otherwise. The frontend of a tier is
// published by AgentQ (dev on every frontend deploy, staging and production by Stage
// and Ship), so `frontend` ignores the tier.
//
// Required env vars:
//   AGENTQ_API_URL     - AgentQ backend base URL
//   URL_SLUG           - Project URL slug
//   DEPLOY_AUTH_TOKEN  - Per-app deploy token, sha256(appId + DEPLOY_AUTH_SECRET)

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadEnv, ROOT_DIR } from "./lib/common.js";

const COMMANDS = ["server", "frontend", "crons", "status", "logs", "help"];
// Marker AgentQ checks for before it runs a tier deploy (AWS_TIERS).
export const AWS_TIERS = ["production", "dev", "staging"];
const TIERS = AWS_TIERS;
const POLL_MS = 4000;
const DEPLOY_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_CRONS = 20;
export const CRON_PATH = /^\/data\/public\/cron\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/;
const CRON_FIELD = /^[0-9*/,-]+$/;

// What the backend archive must never carry: dependencies, local secrets, VCS
// data and build output.
export const ARCHIVE_EXCLUDES = [
  "node_modules", ".env", ".env.*", ".vercel", ".git", "dist",
];

export function parseArgs(argv, env = {}) {
  const [command = "help", ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument: ${a}`);
    const eq = a.indexOf("=");
    const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
    let value = eq === -1 ? rest[i + 1] : a.slice(eq + 1);
    if (eq === -1) {
      if (value === undefined || value.startsWith("--")) throw new Error(`--${key} needs a value`);
      i++;
    }
    opts[key] = value;
  }
  if (!COMMANDS.includes(command)) throw new Error(`Unknown command "${command}". Use: ${COMMANDS.join(", ")}`);
  const allowed = {
    server: ["tier"], frontend: ["tier"], crons: ["tier"], status: ["tier"],
    logs: ["tier", "since", "limit", "build"], help: [],
  }[command];
  for (const k of Object.keys(opts)) {
    if (!allowed.includes(k)) throw new Error(`--${k} is not an option of "${command}"`);
  }
  opts.tier = normalizeTier(opts.tier ?? env.QB_TIER);
  if (opts.limit !== undefined) {
    const n = Number(opts.limit);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error("--limit must be a whole number from 1 to 1000");
    opts.limit = n;
  }
  if (opts.since !== undefined && !/^(\d+[mhd]|\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2}))$/.test(opts.since)) {
    throw new Error("--since must be like 30m, 2h, 1d or 2026-11-23T08:00:00Z");
  }
  return { command, opts };
}

export function normalizeTier(tier) {
  const t = (tier || "production").trim().toLowerCase();
  const n = t === "prod" ? "production" : t;
  if (!TIERS.includes(n)) {
    throw new Error(`Unknown tier "${tier}": use production, dev or staging`);
  }
  return n;
}

/** Check backend/crons.json and return the normalized {crons: [...]}. Throws on any problem. */
export function validateCrons(raw) {
  let doc;
  try { doc = typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) {
    throw new Error(`backend/crons.json is not valid JSON: ${e.message}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error('backend/crons.json must be an object like {"crons": []}');
  const list = doc.crons ?? [];
  if (!Array.isArray(list)) throw new Error('"crons" must be a list');
  if (list.length > MAX_CRONS) throw new Error(`At most ${MAX_CRONS} crons are allowed (found ${list.length})`);
  const seen = new Set();
  const crons = list.map((c, i) => {
    const where = `crons[${i}]`;
    if (!c || typeof c !== "object") throw new Error(`${where} must be an object with "path" and "schedule"`);
    const { path, schedule } = c;
    if (typeof path !== "string" || !CRON_PATH.test(path)) {
      throw new Error(`${where}.path must be under /data/public/cron/ (got ${JSON.stringify(path)})`);
    }
    if (typeof schedule !== "string") throw new Error(`${where}.schedule must be a string`);
    const fields = schedule.trim().split(/\s+/);
    if (fields.length !== 5 || !fields.every((f) => CRON_FIELD.test(f))) {
      throw new Error(`${where}.schedule must be a 5-field UTC cron expression like "0 9 * * *" (got ${JSON.stringify(schedule)})`);
    }
    if (seen.has(path)) throw new Error(`${where}.path ${path} is listed twice`);
    seen.add(path);
    return { path, schedule: fields.join(" ") };
  });
  return { crons };
}

function config(tier = "production") {
  const missing = ["AGENTQ_API_URL", "URL_SLUG", "DEPLOY_AUTH_TOKEN"].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Error: missing environment variables: ${missing.join(", ")}`);
    process.exit(1);
  }
  return {
    base: `${process.env.AGENTQ_API_URL.replace(/\/+$/, "")}/projects/${encodeURIComponent(process.env.URL_SLUG)}/aws`,
    headers: { Authorization: `Bearer ${process.env.DEPLOY_AUTH_TOKEN}` },
    tier,
  };
}

/** Add ?tier= for dev and staging; production sends none (older AgentQ accepts that). */
export function withTier(path, tier) {
  if (!tier || tier === "production") return path;
  return `${path}${path.includes("?") ? "&" : "?"}tier=${encodeURIComponent(tier)}`;
}

async function api(cfg, path, init = {}) {
  const res = await fetch(`${cfg.base}${withTier(path, cfg.tier)}`, { ...init, headers: { ...cfg.headers, ...(init.headers || {}) } });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { detail: text.slice(0, 500) }; }
  if (!res.ok) {
    const detail = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail ?? body);
    const err = new Error(`${res.status}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

// ─── server ────────────────────────────────────────────────────────────────

/** Paths (relative to the project root) that go into the backend archive. */
export function archivePaths(root = ROOT_DIR) {
  if (!existsSync(join(root, "backend", "package.json"))) {
    throw new Error("backend/package.json not found. Run this from the project root.");
  }
  return [
    "backend",
    ...(existsSync(join(root, "shared")) ? ["shared"] : []),
    ...(existsSync(join(root, "package.json")) ? ["package.json"] : []),
  ];
}

export function tarArgs(paths) {
  return ["-czf", "-", ...ARCHIVE_EXCLUDES.map((e) => `--exclude=${e}`), ...paths];
}

// tar writes to stdout: no archive path for tar to misread (GNU tar takes
// "C:\..." for a remote host) and nothing left in tmp.
export function createArchive(root = ROOT_DIR) {
  const args = tarArgs(archivePaths(root));
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let err = "";
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar failed (${code}): ${err.trim()}`))));
  });
}

async function deployServer(cfg) {
  const where = cfg.tier && cfg.tier !== "production" ? ` (${cfg.tier} environment)` : "";
  console.log(`Deploying backend to the install's AWS (ECS Fargate)${where}`);
  const archive = await createArchive();
  console.log(`Uploading ${(archive.length / 1024).toFixed(0)} KB of source`);
  const form = new FormData();
  form.append("file", new Blob([archive], { type: "application/gzip" }), "backend.tar.gz");
  const start = await api(cfg, "/backend/deploy", { method: "POST", body: form });
  console.log(`Build ${start.deployId} started for service ${start.service}`);
  const p = await waitDeploy(cfg, start.deployId);
  if (!p) return 1;
  if (p.url) console.log(`Backend URL: ${p.url}`);
  if (p.warning) console.log(`Warning: ${p.warning}`);
  return await syncCrons(cfg);
}

// Poll a deploy, printing build and rollout lines; returns the final progress or null.
async function waitDeploy(cfg, deployId) {
  let cursor;
  let phase = "building";
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let p;
    try {
      p = await api(cfg, `/backend/deploys/${encodeURIComponent(deployId)}${query({ after: cursor })}`);
    } catch (e) {
      if (e.status >= 500 || e.cause) { console.log(`   (progress check failed, retrying: ${e.message})`); continue; }
      throw e;
    }
    for (const line of p.logs || []) console.log(`   | ${typeof line === "string" ? line : line.text}`);
    cursor = p.cursor || cursor;
    if (p.phase !== phase) {
      phase = p.phase;
      if (phase === "deploying") console.log("Build succeeded. Rolling out the new version...");
    }
    if (phase === "done") return p;
    if (phase === "failed") {
      console.error(`Deploy failed: ${p.error}`);
      console.error(`Build log: npx qb-deploy-aws logs --build ${deployId}`);
      return null;
    }
  }
  console.error("Timed out waiting for the deploy. Check: npx qb-deploy-aws status");
  return null;
}

// ─── frontend ──────────────────────────────────────────────────────────────

// The deployed frontend calls its backend on its own hostname: /api/* goes to
// the backend service with /api removed.
export const FRONTEND_BUILD_ENV = { VITE_BACKEND_SERVER_URL: "/api" };

function run(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: ROOT_DIR, stdio: "inherit", env: { ...process.env, ...env },
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function deployFrontend(opts = {}) {
  if (opts.tier && opts.tier !== "production") {
    console.log("Note: a frontend deploy goes to dev when the app has environments; staging and production get theirs from Stage and Ship.");
  }
  // Publishing is unchanged on AWS: build, then POST to /projects/<slug>/deploy-frontend.
  const script = join(dirname(fileURLToPath(import.meta.url)), "deploy-frontend.js");
  console.log("Deploying frontend (backend at /api on the app's hostname)");
  return await run(process.execPath, [script, "--full"], FRONTEND_BUILD_ENV);
}

// ─── crons ─────────────────────────────────────────────────────────────────

async function syncCrons(cfg) {
  const file = join(ROOT_DIR, "backend", "crons.json");
  const body = validateCrons(existsSync(file) ? readFileSync(file, "utf8") : '{"crons": []}');
  const r = await api(cfg, "/crons", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  });
  const n = (r.crons || []).length;
  console.log(n ? `Crons: ${n} scheduled` : "Crons: none");
  for (const c of r.crons || []) console.log(`   ${c.schedule.padEnd(15)} ${c.path}`);
  return 0;
}

// ─── status / logs ─────────────────────────────────────────────────────────

async function status(cfg) {
  const s = await api(cfg, "/backend/status");
  if (!s.exists) {
    console.log("No backend deployed yet. Deploy with: npx qb-deploy-aws server");
  } else {
    console.log(`Service:   ${s.service}`);
    console.log(`URL:       ${s.url}`);
    console.log(`Running:   ${s.running ?? 0} of ${s.desired ?? 0} task(s)`);
    if (s.image) console.log(`Image:     ${s.image}`);
    if (s.deployedAt) console.log(`Deployed:  ${s.deployedAt}`);
    for (const e of s.lastEvents || []) console.log(`   ${(e.time || "").slice(0, 19).replace("T", " ")} ${e.message}`);
  }
  if (s.lastBuild) console.log(`Last build: ${s.lastBuild.id} ${s.lastBuild.status} (${s.lastBuild.startTime || ""})`);
  return 0;
}

async function logs(cfg, opts) {
  const r = await api(cfg, `/backend/logs${query({ since: opts.since, limit: opts.limit, build: opts.build })}`);
  if (!r.logs.length) {
    console.log(opts.build ? "No log lines for that build." : "No log lines in that window. Try --since 6h.");
    return 0;
  }
  for (const l of r.logs) {
    const text = typeof l === "string" ? l : l.text ?? l.message;
    console.log(opts.build || !l.time ? text : `${l.time.slice(0, 19).replace("T", " ")} ${text}`);
  }
  return 0;
}

function help() {
  console.log(`qb-deploy-aws: deploy and inspect this app in a QwikBuild install on AWS

  npx qb-deploy-aws server     build and roll out the backend, then sync crons
  npx qb-deploy-aws frontend   build the frontend and publish it
  npx qb-deploy-aws crons      sync backend/crons.json (server does this too)
  npx qb-deploy-aws status
  npx qb-deploy-aws logs [--since 1h] [--limit 200] [--build <id>]

The app is served at https://<slug>.apps.<domain>, its backend at /api.`);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  loadEnv();
  let parsed;
  try {
    parsed = parseArgs(argv, process.env);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    return 2;
  }
  const { command, opts } = parsed;
  if (command === "help") return help();
  if (command === "frontend") return await deployFrontend(opts);
  const cfg = config(opts.tier);
  try {
    if (command === "server") return await deployServer(cfg);
    if (command === "crons") return await syncCrons(cfg);
    if (command === "status") return await status(cfg);
    return await logs(cfg, opts);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    return 1;
  }
}

// Run when executed (npx goes through a symlink in node_modules/.bin), not when imported by tests.
const invoked = (() => {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1] || "")).href; } catch { return false; }
})();
if (invoked) {
  main().then((code) => process.exit(code));
}
