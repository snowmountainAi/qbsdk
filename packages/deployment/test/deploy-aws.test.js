import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  parseArgs, normalizeTier, withTier, AWS_TIERS, validateCrons, archivePaths, tarArgs, createArchive, MAX_CRONS,
} from "../bin/deploy-aws.js";

test("parseArgs reads the command and options", () => {
  const { command, opts } = parseArgs(["logs", "--since", "2h", "--limit=50", "--build", "b-1"]);
  assert.equal(command, "logs");
  assert.deepEqual(opts, { since: "2h", limit: 50, build: "b-1", tier: "production" });
});

test("parseArgs defaults to help and rejects unknown commands and options", () => {
  assert.equal(parseArgs([]).command, "help");
  assert.throws(() => parseArgs(["deploy"]), /Unknown command/);
  assert.throws(() => parseArgs(["server", "--since", "1h"]), /not an option of "server"/);
  assert.throws(() => parseArgs(["logs", "--limit", "0"]), /--limit/);
  assert.throws(() => parseArgs(["logs", "--since", "yesterday"]), /--since/);
  assert.throws(() => parseArgs(["logs", "--since"]), /needs a value/);
  assert.throws(() => parseArgs(["server", "extra"]), /Unexpected argument/);
});

test("production, dev and staging are the tiers", () => {
  assert.deepEqual(AWS_TIERS, ["production", "dev", "staging"]);
  assert.equal(normalizeTier(undefined), "production");
  assert.equal(normalizeTier("prod"), "production");
  assert.equal(normalizeTier(" Production "), "production");
  assert.equal(normalizeTier("dev"), "dev");
  assert.throws(() => normalizeTier("qa"), /Unknown tier/);
  assert.equal(parseArgs(["server"], { QB_TIER: "staging" }).opts.tier, "staging");
  assert.equal(parseArgs(["server", "--tier", "dev"], { QB_TIER: "staging" }).opts.tier, "dev");
});

test("a tier is sent as ?tier=, production sends nothing", () => {
  assert.equal(withTier("/backend/deploy", "production"), "/backend/deploy");
  assert.equal(withTier("/backend/deploy", "dev"), "/backend/deploy?tier=dev");
  assert.equal(withTier("/backend/logs?since=1h", "staging"), "/backend/logs?since=1h&tier=staging");
});

test("validateCrons accepts good entries and normalizes spacing", () => {
  const r = validateCrons(JSON.stringify({
    crons: [{ path: "/data/public/cron/daily-digest", schedule: "0  9 * * 1-5" }],
  }));
  assert.deepEqual(r, { crons: [{ path: "/data/public/cron/daily-digest", schedule: "0 9 * * 1-5" }] });
  assert.deepEqual(validateCrons('{"crons": []}'), { crons: [] });
  assert.deepEqual(validateCrons("{}"), { crons: [] });
});

test("validateCrons rejects bad files", () => {
  assert.throws(() => validateCrons("not json"), /not valid JSON/);
  assert.throws(() => validateCrons("[]"), /must be an object/);
  assert.throws(() => validateCrons('{"crons": {}}'), /must be a list/);
  assert.throws(() => validateCrons({ crons: [{ path: "/data/cron/x", schedule: "* * * * *" }] }), /under \/data\/public\/cron/);
  assert.throws(() => validateCrons({ crons: [{ path: "/data/public/cron/x", schedule: "* * * *" }] }), /5-field/);
  assert.throws(() => validateCrons({ crons: [{ path: "/data/public/cron/x", schedule: "@daily x x x x" }] }), /5-field/);
  assert.throws(() => validateCrons({ crons: [{ path: "/data/public/cron/x" }] }), /schedule must be a string/);
  const dup = { path: "/data/public/cron/x", schedule: "* * * * *" };
  assert.throws(() => validateCrons({ crons: [dup, dup] }), /listed twice/);
  const many = Array.from({ length: MAX_CRONS + 1 }, (_, i) => ({ path: `/data/public/cron/j${i}`, schedule: "* * * * *" }));
  assert.throws(() => validateCrons({ crons: many }), /At most 20/);
});

test("archive holds backend, shared and the root package.json, without excluded files", async () => {
  const root = mkdtempSync(join(tmpdir(), "qb-aws-"));
  try {
    const put = (p, body = "x") => { mkdirSync(join(root, p, ".."), { recursive: true }); writeFileSync(join(root, p), body); };
    put("package.json", "{}");
    put("backend/package.json", "{}");
    put("backend/src/server.ts");
    put("backend/.env", "SECRET=1");
    put("backend/.env.local", "SECRET=1");
    put("backend/node_modules/pkg/index.js");
    put("backend/dist/out.js");
    put("shared/types/api.ts");
    put("frontend/src/main.tsx");

    assert.deepEqual(archivePaths(root), ["backend", "shared", "package.json"]);
    assert.ok(tarArgs(["backend"]).includes("--exclude=node_modules"));

    const archive = await createArchive(root);
    const tgz = join(root, "out.tgz");
    writeFileSync(tgz, archive);
    const listed = execFileSync("tar", ["-tzf", "out.tgz"], { cwd: root, encoding: "utf8" })
      .split(/\r?\n/).filter(Boolean).map((l) => l.replace(/\/$/, ""));
    for (const want of ["package.json", "backend/package.json", "backend/src/server.ts", "shared/types/api.ts"]) {
      assert.ok(listed.includes(want), `missing ${want}: ${listed.join(", ")}`);
    }
    assert.ok(!listed.some((l) => l.startsWith("frontend")), "frontend must not be packed");
    assert.ok(!listed.some((l) => l.includes(".env")), ".env files must not be packed");
    assert.ok(!listed.some((l) => l.includes("node_modules")), "node_modules must not be packed");
    assert.ok(!listed.some((l) => l.includes("/dist")), "dist must not be packed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archivePaths needs backend/package.json", () => {
  const root = mkdtempSync(join(tmpdir(), "qb-aws-"));
  try {
    assert.throws(() => archivePaths(root), /backend\/package.json not found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
