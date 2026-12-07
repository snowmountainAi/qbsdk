import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "os";
import { join } from "path";
import { readFileSync } from "fs";
import {
  pullTimeoutSeconds, drizzleKitCommand, bundledDrizzleKitBin, runDrizzlePull, DEFAULT_PULL_TIMEOUT_SECONDS,
} from "../bin/lib/drizzle-pull.js";

const node = (code) => ({ file: process.execPath, args: ["-e", code], shell: false, label: "test" });
const logPath = join(tmpdir(), `qb-db-pull.test.${process.pid}.log`);

test("time limit defaults to 150s, reads DB_PULL_TIMEOUT_SECONDS, never below 10s", () => {
  assert.equal(pullTimeoutSeconds({}), DEFAULT_PULL_TIMEOUT_SECONDS);
  assert.equal(pullTimeoutSeconds({ DB_PULL_TIMEOUT_SECONDS: "90" }), 90);
  assert.equal(pullTimeoutSeconds({ DB_PULL_TIMEOUT_SECONDS: "3" }), 10);
  assert.equal(pullTimeoutSeconds({ DB_PULL_TIMEOUT_SECONDS: "soon" }), DEFAULT_PULL_TIMEOUT_SECONDS);
});

test("uses the bundled drizzle-kit when it is installed, the app's when asked", () => {
  const cmd = drizzleKitCommand("backend/drizzle.config.ts", {});
  if (bundledDrizzleKitBin()) {
    assert.equal(cmd.file, process.execPath);
    assert.deepEqual(cmd.args.slice(1), ["pull", "--config", "backend/drizzle.config.ts"]);
    assert.match(cmd.label, /bundled/);
  } else {
    assert.equal(cmd.file, "npx");
  }
  const app = drizzleKitCommand("c.ts", { DB_TOOLS_DRIZZLE_KIT: "app" });
  assert.equal(app.file, "npx");
  assert.deepEqual(app.args, ["drizzle-kit", "pull", "--config", "c.ts"]);
});

test("a pull that runs past the time limit is stopped and says so", async () => {
  const started = Date.now();
  await assert.rejects(
    runDrizzlePull({ projectRoot: process.cwd(), configPath: "x", timeoutSeconds: 1, logPath,
      command: node("console.log('Pulling schema...'); setTimeout(() => {}, 60000)") }),
    (err) => /timed out after 1s/.test(err.message) && /Pulling schema/.test(err.message),
  );
  assert.ok(Date.now() - started < 10000, "the process was killed, not waited for");
});

test("a failed pull reports the exit code and its last output", async () => {
  await assert.rejects(
    runDrizzlePull({ projectRoot: process.cwd(), configPath: "x", timeoutSeconds: 30, logPath,
      command: node("console.error('relation does not exist'); process.exit(3)") }),
    (err) => /exit code 3/.test(err.message) && /relation does not exist/.test(err.message),
  );
  assert.match(readFileSync(logPath, "utf8"), /relation does not exist/);
});

test("a successful pull resolves", async () => {
  const r = await runDrizzlePull({ projectRoot: process.cwd(), configPath: "x", timeoutSeconds: 30, logPath,
    command: node("console.log('ok')") });
  assert.equal(typeof r.seconds, "number");
});
