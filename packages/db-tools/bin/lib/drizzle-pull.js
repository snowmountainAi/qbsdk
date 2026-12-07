// Runs `drizzle-kit pull` for qb-db-pull and qb-db-migrate.
//
// - It runs the drizzle-kit this package depends on (the fork with the fast,
//   parallel pull), not whichever drizzle-kit the app has installed. Apps made
//   from older templates pin upstream drizzle-kit, whose pull can take minutes
//   on a large schema. Set DB_TOOLS_DRIZZLE_KIT=app to use the app's own copy.
// - The pull has a time limit (DB_PULL_TIMEOUT_SECONDS, default 150), so a slow
//   pull cannot outlast the caller's own command timeout.
// - The output is kept, so a failure says why.

import { createWriteStream, existsSync, readFileSync } from "fs";
import { createRequire } from "module";
import { join } from "path";
import { tmpdir } from "os";
import { spawn } from "child_process";

const isWindows = process.platform === "win32";

export const DEFAULT_PULL_TIMEOUT_SECONDS = 150;

export function pullTimeoutSeconds(env = process.env) {
  const n = parseInt(env.DB_PULL_TIMEOUT_SECONDS || "", 10);
  return Math.max(10, Number.isFinite(n) ? n : DEFAULT_PULL_TIMEOUT_SECONDS);
}

/** Path to the drizzle-kit CLI bundled with this package, or null. */
// drizzle-kit's "exports" do not include package.json, so it cannot be
// require.resolve()d. Walk the same node_modules folders Node would search
// from this file instead (with pnpm that is this package's own dependency).
export function bundledDrizzleKitBin() {
  try {
    const require = createRequire(import.meta.url);
    for (const dir of require.resolve.paths("drizzle-kit") || []) {
      const pkgPath = join(dir, "drizzle-kit", "package.json");
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["drizzle-kit"];
      if (!rel) continue;
      const bin = join(dir, "drizzle-kit", rel);
      if (existsSync(bin)) return { bin, version: pkg.version };
    }
  } catch {}
  return null;
}

/** The command that runs drizzle-kit: [file, args, options]. */
export function drizzleKitCommand(configPath, env = process.env) {
  const bundled = env.DB_TOOLS_DRIZZLE_KIT === "app" ? null : bundledDrizzleKitBin();
  if (bundled) {
    return {
      file: process.execPath,
      args: [bundled.bin, "pull", "--config", configPath],
      shell: false,
      label: `drizzle-kit ${bundled.version} (bundled with qbsdk-db-tools)`,
    };
  }
  return {
    file: "npx",
    args: ["drizzle-kit", "pull", "--config", configPath],
    shell: true,
    label: "drizzle-kit (app's own, via npx)",
  };
}

// Last lines of the output, without spinner redraws and colour codes.
function tidy(text) {
  const seen = new Set();
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r|\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !seen.has(line) && seen.add(line))
    .slice(-40)
    .join("\n");
}

function hint(output) {
  if (output.includes("@neondatabase/serverless")) {
    return "\nHint: drizzle-kit used the '@neondatabase/serverless' websocket driver, which can hang. " +
      "Make sure 'pg' can be imported from drizzle-kit (this package depends on it; reinstall dependencies).";
  }
  return "";
}

/**
 * Run drizzle-kit pull. Resolves when it succeeds; rejects with the reason and
 * the last lines of output when it fails or runs past the time limit.
 */
export function runDrizzlePull({
  projectRoot,
  configPath,
  env = process.env,
  timeoutSeconds = pullTimeoutSeconds(env),
  logPath = join(tmpdir(), "qb-db-pull.last.log"),
  command = drizzleKitCommand(configPath, env), // tests pass their own
}) {
  const cmd = command;
  console.log(`Running ${cmd.label} pull (time limit ${timeoutSeconds}s)...\n`);

  const log = createWriteStream(logPath, { flags: "w" });
  let output = "";
  const keep = (data) => {
    const text = data.toString();
    log.write(text);
    output = (output + text).slice(-20000);
  };

  return new Promise((resolve, reject) => {
    const started = Date.now();
    // detached (not on Windows) puts drizzle-kit and anything it starts in one
    // process group, so a timeout stops all of them.
    const proc = spawn(cmd.file, cmd.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: cmd.shell,
      cwd: projectRoot,
      env,
      detached: !isWindows,
    });

    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWindows) proc.kill("SIGKILL");
        else process.kill(-proc.pid, "SIGKILL");
      } catch {
        try { proc.kill("SIGKILL"); } catch {}
      }
    }, timeoutSeconds * 1000);

    proc.on("error", (error) => {
      clearTimeout(killer);
      reject(new Error(`Failed to start drizzle-kit: ${error.message}`));
    });

    proc.stdout?.on("data", (data) => { keep(data); process.stdout.write(data); });
    proc.stderr?.on("data", (data) => { keep(data); process.stderr.write(data); });

    // EPIPE here just means drizzle-kit closed stdin before we stopped writing.
    proc.stdin?.on("error", (err) => {
      if (err.code === "EPIPE") return;
      console.error(`stdin error: ${err.message}`);
    });

    // Auto-confirm any prompts.
    const confirmInterval = setInterval(() => {
      if (proc.stdin?.writable) proc.stdin.write("y\n");
    }, 100);

    proc.on("close", (code) => {
      clearInterval(confirmInterval);
      clearTimeout(killer);
      log.end();
      const secs = Math.round((Date.now() - started) / 1000);
      const last = tidy(output) || "(drizzle-kit printed nothing)";
      if (timedOut) {
        reject(new Error(
          `drizzle-kit pull timed out after ${timeoutSeconds}s and was stopped. ` +
          `Full output: ${logPath}\n--- last output ---\n${last}${hint(output)}`
        ));
      } else if (code !== 0) {
        reject(new Error(
          `drizzle-kit pull failed with exit code ${code} after ${secs}s. ` +
          `Full output: ${logPath}\n--- last output ---\n${last}${hint(output)}`
        ));
      } else {
        console.log(`\ndrizzle-kit pull finished in ${secs}s`);
        resolve({ seconds: secs });
      }
    });
  });
}
