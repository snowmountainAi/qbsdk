import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { tarOutcome, runTar } from "../bin/lib/tar-archive.js";

const CHANGED = "tar: .: file changed as we read it\n";

test("exit 0 with an archive is ok", () => {
  assert.equal(tarOutcome(0, "", true), "ok");
});

test("exit 1 for files changing while read is a warning, not a failure", () => {
  assert.equal(tarOutcome(1, CHANGED, true), "ok_with_changes");
  assert.equal(tarOutcome(1, "tar: ./frontend/vite.config.ts.timestamp-1.mjs: file removed before we read it\n", true), "ok_with_changes");
});

test("anything else fails", () => {
  assert.equal(tarOutcome(1, CHANGED, false), "failed", "no archive written");
  assert.equal(tarOutcome(1, CHANGED + "tar: ./x: Cannot open: Permission denied\n", true), "failed");
  assert.equal(tarOutcome(1, "", true), "failed");
  assert.equal(tarOutcome(2, CHANGED, true), "failed");
});

test("runTar accepts the warning, retries a real failure once, then gives up", async () => {
  const archivePath = join(tmpdir(), `tar-test-${process.pid}.tgz`);
  writeFileSync(archivePath, "x");
  try {
    let calls = 0;
    const warn = await runTar([], { archivePath, run: async () => (calls++, { code: 1, stderr: CHANGED }) });
    assert.deepEqual([warn.success, warn.outcome, calls], [true, "ok_with_changes", 1]);

    calls = 0;
    const flaky = await runTar([], { archivePath, run: async () => (++calls === 1 ? { code: 2, stderr: "boom" } : { code: 0, stderr: "" }) });
    assert.deepEqual([flaky.success, calls], [true, 2]);

    calls = 0;
    const bad = await runTar([], { archivePath, run: async () => (calls++, { code: 2, stderr: "boom" }) });
    assert.deepEqual([bad.success, bad.error, calls], [false, "tar failed with exit code 2", 2]);
  } finally {
    rmSync(archivePath, { force: true });
  }
});
