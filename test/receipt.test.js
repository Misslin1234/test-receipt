"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { gitState, parsePorcelainZ } = require("../lib/git");
const { evaluate } = require("../lib/receipt");
const { execute, TAIL_LIMIT } = require("../lib/run");
const { commitAll, initRepo, tempDir, writeFile } = require("../support/helpers");

const node = process.execPath;

test("porcelain -z splits renames on NUL", () => {
  const entries = parsePorcelainZ("R  old\0new\0 M src/a.js\0");
  assert.deepEqual(entries, [
    { xy: "R ", path: "new", from: "old" },
    { xy: " M", path: "src/a.js" },
  ]);
});

test("fingerprint tracks dirty file contents and ignores gitignored files", () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, ".gitignore", "ignored.txt\n.test-receipt/\n");
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");

  const clean = gitState(dir);
  assert.equal(clean.dirty, false);
  assert.equal(gitState(dir).treeFingerprint, clean.treeFingerprint);

  writeFile(dir, "ignored.txt", "noise\n");
  assert.equal(gitState(dir).treeFingerprint, clean.treeFingerprint);

  writeFile(dir, "app.js", "module.exports = 2;\n");
  const dirty = gitState(dir);
  assert.equal(dirty.dirty, true);
  assert.notEqual(dirty.treeFingerprint, clean.treeFingerprint);

  writeFile(dir, "app.js", "module.exports = 3;\n");
  assert.notEqual(gitState(dir).treeFingerprint, dirty.treeFingerprint);
});

test("a passing run writes a fresh receipt and a later edit makes it stale", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, ".gitignore", ".test-receipt/\n");
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");

  const result = await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  assert.equal(result.receipt.ok, true);
  assert.equal(result.receipt.exitCode, 0);
  assert.equal(typeof result.receipt.startedAt, "string");
  assert.equal(typeof result.receipt.endedAt, "string");
  assert.equal(typeof result.receipt.durationMs, "number");
  assert.equal(result.receipt.git.commit, gitState(dir).commit);
  assert.equal(result.receipt.git.dirty, false);
  assert.equal(evaluate(dir).reason, "fresh");

  writeFile(dir, "app.js", "module.exports = 2;\n");
  assert.equal(evaluate(dir).reason, "dirty-mismatch");
});

test("a failing command still writes a receipt and does not count as fresh", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, ".gitignore", ".test-receipt/\n");
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");

  const result = await execute(dir, [{ command: node + ' -e "process.exit(3)"', source: "cli" }]);
  assert.equal(result.receipt.ok, false);
  assert.equal(result.receipt.exitCode, 3);
  assert.equal(evaluate(dir).reason, "exit-nonzero");
});

test("outside a git repo the receipt cannot be fresh", async () => {
  const dir = tempDir();
  writeFile(dir, "app.js", "module.exports = 1;\n");
  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  assert.equal(fs.existsSync(path.join(dir, ".test-receipt", "latest.json")), true);
  assert.equal(evaluate(dir).reason, "not-a-git-repo");
});

test("the first run adds one gitignore entry and a second run does not duplicate it", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");
  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  const lines = fs
    .readFileSync(path.join(dir, ".gitignore"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() === ".test-receipt/");
  assert.equal(lines.length, 1);
  assert.equal(evaluate(dir).fresh, true);
});

test("a gitignore in the repository root covers a subdirectory run", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, ".gitignore", ".test-receipt/\n");
  writeFile(dir, "pkg/a/f.js", "1\n");
  commitAll(dir, "init");
  const sub = path.join(dir, "pkg", "a");
  await execute(sub, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  assert.equal(fs.existsSync(path.join(sub, ".gitignore")), false);
  assert.equal(evaluate(sub).reason, "fresh");
});

test("a global excludes file does not replace the project gitignore line", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");
  const exclude = path.join(tempDir(), "exclude");
  fs.writeFileSync(exclude, ".test-receipt/\n");
  execFileSync("git", ["config", "core.excludesFile", exclude], { cwd: dir });

  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  const lines = fs
    .readFileSync(path.join(dir, ".gitignore"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() === ".test-receipt/");
  assert.deepEqual(lines, [".test-receipt/"]);
});

test("info/exclude does not replace the project gitignore line", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), ".test-receipt/\n");
  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  const text = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
  assert.match(text, /(^|\n)\.test-receipt\/\n/);
});

test("a symlinked working directory ignores a receipt outside the repository", async () => {
  const base = tempDir();
  const real = path.join(base, "real", "repo");
  fs.mkdirSync(path.join(real, "sub"), { recursive: true });
  initRepo(real);
  writeFile(real, "app.js", "module.exports = 1;\n");
  commitAll(real, "init");

  const linkParent = path.join(base, "linkparent");
  fs.mkdirSync(linkParent);
  const link = path.join(linkParent, "repo");
  fs.symlinkSync(real, link, "dir");
  const outside = path.join(linkParent, ".test-receipt", "latest.json");
  writeFile(
    linkParent,
    ".test-receipt/latest.json",
    JSON.stringify({
      schemaVersion: 1,
      ok: true,
      exitCode: 0,
      command: "npm test",
      git: { commit: "abc", dirty: false, treeFingerprint: "sha256:outside" },
    }) + "\n"
  );

  const sub = path.join(link, "sub");
  const missing = evaluate(sub);
  assert.equal(missing.reason, "no-receipt");
  assert.notEqual(path.resolve(missing.receiptPath), path.resolve(outside));

  writeFile(real, ".gitignore", ".test-receipt/\n");
  commitAll(real, "ignore receipts");
  await execute(real, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  const fresh = evaluate(sub);
  assert.equal(fresh.reason, "fresh", fresh.detail);
  assert.notEqual(path.resolve(fresh.receiptPath), path.resolve(outside));
  const realReceipt = fs.realpathSync(fresh.receiptPath);
  const realRoot = fs.realpathSync(real);
  assert.ok(realReceipt.startsWith(realRoot + path.sep), realReceipt);
});

test("outputTail keeps the end of long output", async () => {
  const dir = tempDir();
  const result = await execute(dir, [
    {
      command: node + " -e \"process.stdout.write('A'.repeat(5000)+'END')\"",
      source: "cli",
    },
  ]);
  assert.ok(result.receipt.commands[0].outputTail.endsWith("END"));
  assert.ok(result.receipt.commands[0].outputTail.length <= TAIL_LIMIT);
});

test("a subdirectory run hashes the whole repo, so content edits go stale", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, "pkg/a/package.json", "{\"name\":\"a\"}\n");
  writeFile(dir, "pkg/a/f.js", "module.exports = 1;\n");
  writeFile(dir, "pkg/shared/s.js", "module.exports = 1;\n");
  commitAll(dir, "init");

  const pkg = path.join(dir, "pkg", "a");
  writeFile(dir, "pkg/a/f.js", "module.exports = 2;\n");
  writeFile(dir, "pkg/shared/s.js", "module.exports = 2;\n");
  await execute(pkg, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);

  assert.equal(fs.existsSync(path.join(pkg, ".test-receipt", "latest.json")), true);
  assert.equal(fs.existsSync(path.join(dir, ".test-receipt", "latest.json")), false);
  assert.equal(evaluate(pkg).reason, "fresh");

  writeFile(dir, "pkg/a/f.js", "module.exports = 3;\n");
  assert.equal(evaluate(pkg).reason, "fingerprint-mismatch");

  writeFile(dir, "pkg/a/f.js", "module.exports = 2;\n");
  assert.equal(evaluate(pkg).reason, "fresh");
  assert.equal(gitState(pkg).treeFingerprint, gitState(dir).treeFingerprint);

  writeFile(dir, "pkg/shared/s.js", "module.exports = 3;\n");
  assert.equal(evaluate(pkg).reason, "fingerprint-mismatch");
});

test("a .test-receipt directory anywhere in the repo is not fingerprinted", () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, "pkg/a/f.js", "module.exports = 1;\n");
  commitAll(dir, "init");

  const before = gitState(path.join(dir, "pkg", "a")).treeFingerprint;
  writeFile(dir, "pkg/a/.test-receipt/extra.txt", "noise\n");
  assert.equal(gitState(dir).treeFingerprint, before);
  assert.equal(gitState(path.join(dir, "pkg", "a")).treeFingerprint, before);

  writeFile(dir, "pkg/a/f.js", "module.exports = 2;\n");
  assert.notEqual(gitState(dir).treeFingerprint, before);
});

test("a command that writes an unignored file still leaves a fresh receipt", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, ".gitignore", ".test-receipt/\n");
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");

  await execute(dir, [
    {
      command: node + " -e \"require('fs').writeFileSync('coverage.txt','cov')\"",
      source: "cli",
    },
  ]);
  assert.equal(evaluate(dir).reason, "fresh");

  writeFile(dir, "app.js", "module.exports = 2;\n");
  assert.equal(evaluate(dir).reason, "fingerprint-mismatch");
});

test("a new commit invalidates the receipt", async () => {
  const dir = tempDir();
  initRepo(dir);
  writeFile(dir, ".gitignore", ".test-receipt/\n");
  writeFile(dir, "app.js", "module.exports = 1;\n");
  commitAll(dir, "init");
  await execute(dir, [{ command: node + ' -e "process.exit(0)"', source: "cli" }]);
  writeFile(dir, "app.js", "module.exports = 2;\n");
  commitAll(dir, "edit");
  assert.equal(evaluate(dir).reason, "commit-mismatch");
});
