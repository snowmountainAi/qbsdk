// Creating the frontend deploy archive with the system `tar`.
//
// GNU tar exits 1 when a file changed while it was being read ("file changed as
// we read it"), for example when a dev server or an agent writes into the
// project during the deploy. That is a warning: the archive is still written.
// Exit 2 (or any other failure) is fatal. On Windows and macOS `tar` is bsdtar,
// which does not report this case with exit 1.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const CHANGED_WHILE_READING = /file changed as we read it|file removed before we read it|file shrank by \d+ bytes/i;

/** Decide what a tar run means: "ok", "ok_with_changes" or "failed". */
export function tarOutcome(code, stderr, archiveExists) {
  if (code === 0 && archiveExists) return "ok";
  if (code === 1 && archiveExists) {
    const problems = String(stderr || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !CHANGED_WHILE_READING.test(l));
    if (problems.length === 0 && CHANGED_WHILE_READING.test(String(stderr))) return "ok_with_changes";
  }
  return "failed";
}

function runTarOnce(args, cwd) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn("tar", args, { cwd, stdio: ["ignore", "inherit", "pipe"] });
    child.stderr.on("data", (d) => { stderr += d; process.stderr.write(d); });
    child.on("close", (code) => resolve({ code, stderr }));
    child.on("error", (err) => resolve({ code: -1, stderr: err.message }));
  });
}

/**
 * Run tar, accepting "file changed as we read it" and retrying once on any
 * other failure. Resolves { success, outcome, code, error? }.
 */
export async function runTar(args, { cwd, archivePath, attempts = 2, run = runTarOnce }) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    last = await run(args, cwd);
    const outcome = tarOutcome(last.code, last.stderr, existsSync(archivePath));
    if (outcome !== "failed") return { success: true, outcome, code: last.code };
    if (i < attempts) console.log(`   tar exited with code ${last.code}; retrying (${i + 1}/${attempts})...`);
  }
  return { success: false, outcome: "failed", code: last.code, error: `tar failed with exit code ${last.code}` };
}
