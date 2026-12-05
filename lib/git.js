"use strict";

const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { RECEIPT_DIR } = require("./constants");

function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}

function runGit(cwd, args) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function isReceiptPath(filePath) {
  const norm = String(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
  return norm.split("/").includes(RECEIPT_DIR);
}

// git status --porcelain -z uses XY<space>PATH\0, and a rename adds PATH\0DEST\0.
function parsePorcelainZ(text) {
  if (!text) return [];
  const parts = String(text).split("\0");
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.length < 4) continue;
    const xy = part.slice(0, 2);
    const pathPart = part.slice(3);
    const renamed = xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C";
    if (renamed) {
      const dest = parts[i + 1] || "";
      i += 1;
      if (dest) entries.push({ xy, path: dest, from: pathPart });
    } else if (pathPart) {
      entries.push({ xy, path: pathPart });
    }
  }
  return entries;
}

function pathInRoot(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, rel);
  if (abs === base) return null;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (!abs.startsWith(prefix)) return null;
  return abs;
}

function hashFile(hash, abs) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      hash.update("SYMLINK:");
      hash.update(fs.readlinkSync(abs));
      return;
    }
    if (st.isFile()) {
      hash.update(fs.readFileSync(abs));
      return;
    }
    hash.update("NOT_FILE");
  } catch (err) {
    hash.update("UNREADABLE:" + (err.code || "ERR"));
  }
}

function emptyGit(extra) {
  return {
    inGit: false,
    gitMissing: false,
    commit: null,
    dirty: null,
    treeFingerprint: null,
    ...extra,
  };
}

function gitState(cwd) {
  const probe = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.error && probe.error.code === "ENOENT") {
    return emptyGit({ gitMissing: true });
  }
  if (probe.status !== 0 || String(probe.stdout || "").trim() !== "true") {
    return emptyGit();
  }

  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  const root = top.status === 0 && top.stdout.trim() ? top.stdout.trim() : path.resolve(cwd);
  const head = runGit(root, ["rev-parse", "HEAD"]);
  const commit = head.status === 0 ? head.stdout.trim() : null;
  const status = runGit(root, ["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
  if (status.status !== 0) {
    return {
      inGit: true,
      gitMissing: false,
      commit,
      dirty: null,
      treeFingerprint: null,
      error: (status.stderr || "git status failed").trim(),
    };
  }

  const entries = parsePorcelainZ(status.stdout)
    .filter((entry) => entry.path && !isReceiptPath(entry.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const hash = crypto.createHash("sha256");
  hash.update(commit == null ? "NO_COMMIT" : commit);
  hash.update("\n");
  for (const entry of entries) {
    hash.update(entry.xy + " " + entry.path);
    hash.update("\n");
    const abs = pathInRoot(root, entry.path);
    if (!abs) {
      hash.update("OUTSIDE\n");
      continue;
    }
    hash.update(entry.path);
    hash.update("\0");
    hashFile(hash, abs);
    hash.update("\n");
  }

  return {
    inGit: true,
    gitMissing: false,
    commit,
    dirty: entries.length > 0,
    treeFingerprint: "sha256:" + hash.digest("hex"),
  };
}

// check-ignore -v prints `source:line:pattern<TAB>path`. The source of a
// work-tree gitignore is relative to the repository root. Global excludes
// and `.git/info/exclude` are not committed, so they do not count.
function ignoreSource(line) {
  const tab = line.indexOf("\t");
  const head = tab === -1 ? line : line.slice(0, tab);
  const match = head.match(/:(\d+):/);
  if (!match) return null;
  return head.slice(0, match.index);
}

function isProjectIgnoreSource(root, source) {
  let rel = String(source).replace(/\\/g, "/").replace(/^\.\//, "");
  if (path.isAbsolute(source)) {
    const fromRoot = path.relative(path.resolve(root), path.resolve(source));
    if (!fromRoot || fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) return false;
    rel = fromRoot.split(path.sep).join("/");
  }
  if (!rel || rel === ".git" || rel.startsWith(".git/")) return false;
  if (rel.split("/").includes("..")) return false;
  return true;
}

function workTreeRoot(cwd) {
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || !String(top.stdout || "").trim()) return null;
  return path.resolve(top.stdout.trim());
}

function projectIgnoresReceipt(cwd, root) {
  const check = runGit(cwd, ["check-ignore", "-v", "--", RECEIPT_DIR + "/latest.json"]);
  if (check.status !== 0) return false;
  for (const raw of String(check.stdout || "").split(/\n/)) {
    const source = ignoreSource(raw.replace(/\r$/, ""));
    if (source && isProjectIgnoreSource(root, source)) return true;
  }
  return false;
}

function ensureGitignore(cwd) {
  const state = gitState(cwd);
  if (!state.inGit) return { changed: false, git: state };
  const root = workTreeRoot(cwd);
  if (root && projectIgnoresReceipt(cwd, root)) return { changed: false, git: state };

  const file = path.join(cwd, ".gitignore");
  let text = "";
  if (fs.existsSync(file)) text = fs.readFileSync(file, "utf8");
  const already = text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed === ".test-receipt/" || trimmed === ".test-receipt";
  });
  if (already) return { changed: false, git: state };

  const block = "# Local test receipts. Do not commit.\n.test-receipt/\n";
  const prefix = text.length === 0 || text.endsWith("\n") ? "" : "\n";
  fs.appendFileSync(file, text.length === 0 ? block : prefix + "\n" + block);
  return { changed: true, git: gitState(cwd) };
}

module.exports = {
  gitState,
  ensureGitignore,
  parsePorcelainZ,
  isReceiptPath,
  runGit,
};
