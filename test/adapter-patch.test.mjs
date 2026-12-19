import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IgnoreMatcher } from "../dist-test/matcher.mjs";
import {
  installEarlyExclude,
  findUnsupportedAdapterReasons,
} from "../dist-test/adapter-patch.mjs";

function cleanSlashes(p) {
  const out = p.replace(/([\\/])+/g, "/").replace(/(^\/+|\/+$)/g, "");
  return out === "" ? "/" : out;
}
function norm(p) {
  return cleanSlashes(p).normalize("NFC");
}
function dirname(p) {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
}
function basename(p) {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}
function isDot(p) {
  for (let cur = p; cur; cur = dirname(cur)) {
    if (basename(cur).startsWith(".")) return true;
  }
  return false;
}

/**
 * Faithful replica of Obsidian 1.15.1's `NodeFSAdapter` (extracted signatures & control flow)
 * with instrumentation spies on fsPromises.readdir, fsPromises.lstat, and fs.watch.
 */
class MockNodeFSAdapter {
  constructor(basePath, { recursive = true, insensitive = true } = {}) {
    this.basePath = basePath;
    this.RS = recursive;
    this.insensitive = insensitive;
    this.files = {};
    this.watchers = {};
    this.handler = null;
    this.promise = Promise.resolve();
    this.unreadablePaths = [];
    this.events = [];
    this.readdirCalls = [];
    this.lstatCalls = [];
    this.watchCalls = [];
    this.onFileChangeCalls = [];
    this.reconcileFileCalls = [];

    const self = this;
    this.fs = {
      watch(targetPath, opts) {
        self.watchCalls.push({ path: targetPath, opts });
        return fs.watch(targetPath, opts);
      },
    };
    this.fsPromises = {
      async readdir(targetPath, opts) {
        self.readdirCalls.push(targetPath);
        return fs.promises.readdir(targetPath, opts);
      },
      async realpath(targetPath) {
        return fs.promises.realpath(targetPath);
      },
      async lstat(targetPath) {
        self.lstatCalls.push(targetPath);
        return fs.promises.lstat(targetPath);
      },
      async stat(targetPath) {
        return fs.promises.stat(targetPath);
      },
    };
  }

  getRealPath(p) {
    let cur = p;
    while (cur) {
      if (Object.hasOwn(this.files, cur)) {
        return this.files[cur].realpath + p.slice(cur.length);
      }
      cur = dirname(cur);
    }
    return p;
  }

  getFullRealPath(p) {
    return path.join(this.basePath, p);
  }

  getFullPath(p) {
    return this.getFullRealPath(this.getRealPath(p));
  }

  queue(fn) {
    const next = this.promise.then(fn, fn);
    this.promise = next;
    return next;
  }

  trigger(type, p, oldPath, stat) {
    this.events.push({ type, path: p, oldPath, stat });
    if (this.handler) this.handler(type, p, oldPath, stat);
  }

  removeFile(p) {
    const entry = this.files[p];
    delete this.files[p];
    if (entry) {
      this.trigger(entry.type === "file" ? "file-removed" : "folder-removed", p);
    }
  }

  async watch(handler) {
    this.stopWatch();
    this.handler = handler;
    await this.startWatchPath("/");
    return this.queue(() => this.listAll());
  }

  stopWatch() {
    for (const k of Object.keys(this.watchers)) {
      this.stopWatchPath(k);
    }
    this.handler = null;
  }

  stopWatchPath(k) {
    const w = this.watchers[k];
    if (w) {
      w.watcher.close();
      delete this.watchers[k];
    }
  }

  async startWatchPath(t) {
    const e = this.getRealPath(t);
    if (this.watchers[t]) return;
    const i = this.getFullPath(t);
    let r = i;
    try {
      r = await this.fsPromises.realpath(i);
    } catch {}
    const n = this.fs.watch(i, { persistent: false, encoding: "utf8", recursive: this.RS });
    n.on("change", (_a, s) => {
      const l = e === "/" ? s : e + "/" + s;
      this.onFileChange(l);
    });
    n.on("error", () => this.onFileChange(e));
    this.watchers[t] = { watcher: n, resolvedPath: r };
  }

  onFileChange(t) {
    this.onFileChangeCalls.push(t);
    if (!t) return;
    t = cleanSlashes(t);
    setTimeout(() => {
      if (!this.handler) return;
      const e = norm(t);
      this.queue(() => this.reconcileFile(t, e, false));
    }, 0);
  }

  async listAll() {
    this.files = { "/": { type: "folder", realpath: "/" } };
    this.unreadablePaths = [];
    await this.listRecursive("");
  }

  async listRecursive(t) {
    const full = this.getFullRealPath(t);
    const items = await this.fsPromises.readdir(full);
    await Promise.all(items.map((name) => this.listRecursiveChild(t, name)));
  }

  async listRecursiveChild(t, e) {
    const real = cleanSlashes(t === "" ? e : t + "/" + e);
    const n = norm(real);
    this.trigger("raw", n);
    if (isDot(n)) return this.reconcileDeletion(real, n);
    try {
      await this.reconcileFileInternal(real, n);
    } catch (err) {
      if (err.code === "ENOENT") await this.reconcileDeletion(real, n, true);
      else throw err;
    }
  }

  async reconcileFile(t, e, i = true) {
    this.reconcileFileCalls.push({ real: t, norm: e });
    this.trigger("raw", e);
    if (isDot(e)) return this.reconcileDeletion(t, e, i);
    const parent = dirname(e);
    if (parent && parent !== "/" && !this.files[e]) {
      await this.reconcileFile(dirname(t), parent, i);
    }
    try {
      const full = this.getFullRealPath(t);
      if (this.insensitive && t !== "/") {
        const dir = path.dirname(full);
        const base = path.basename(e);
        const names = (await this.fsPromises.readdir(dir)).map((c) => c.normalize("NFC"));
        if (!names.includes(base)) return this.reconcileDeletion(t, e, i);
      }
      await this.reconcileFileInternal(t, e);
    } catch (err) {
      if (err.code === "ENOENT") await this.reconcileDeletion(t, e, i);
      else throw err;
    }
  }

  async reconcileFileInternal(t, e) {
    const st = await this.fsPromises.lstat(this.getFullRealPath(t));
    if (st.isFile()) await this.reconcileFileCreation(t, e, st);
    else if (st.isDirectory()) await this.reconcileFolderCreation(t, e);
    else if (st.isSymbolicLink()) await this.reconcileSymbolicLinkCreation(t, e);
  }

  async reconcileFileCreation(t, e, st) {
    const meta = { ctime: Math.round(st.ctimeMs), mtime: Math.round(st.mtimeMs), size: st.size };
    const existing = this.files[e];
    if (existing) {
      existing.realpath = t;
      if (existing.type === "file") {
        if (existing.mtime !== meta.mtime || existing.size !== meta.size) {
          existing.mtime = meta.mtime;
          existing.size = meta.size;
          this.trigger("raw", e, e, meta);
          this.trigger("modified", e, e, meta);
        }
        return;
      }
      this.removeFile(e);
    }
    this.files[e] = { type: "file", realpath: t, ...meta };
    this.trigger("file-created", e, e, meta);
  }

  async reconcileFolderCreation(t, e) {
    if (Object.hasOwn(this.files, e)) {
      this.files[e].realpath = t;
      return;
    }
    this.files[e] = { type: "folder", realpath: t };
    this.trigger("folder-created", e);
    if (!this.RS) await this.startWatchPath(e);
    await this.listRecursive(t);
  }

  async reconcileSymbolicLinkCreation(t, e) {
    const full = this.getFullRealPath(t);
    let real;
    try {
      real = await this.fsPromises.realpath(full);
    } catch {
      return;
    }
    const st = await this.fsPromises.stat(full);
    if (st.isFile()) await this.reconcileFileCreation(t, e, st);
    else if (st.isDirectory()) {
      if (this.RS) await this.startWatchPath(e);
      await this.reconcileFolderCreation(t, e);
    }
  }

  async reconcileDeletion(t, e, force = true) {
    if (e === "/") return;
    this.stopWatchPath(e);
    const entry = this.files[e];
    if (!entry) return;
    if (!force) return;
    if (entry.type === "folder") {
      for (const k of Object.keys(this.files)) {
        if (k.startsWith(e + "/")) this.removeFile(k);
      }
    }
    this.removeFile(e);
  }
}

function makeTempVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ee-vault-"));
  const write = (rel, body = "ok") => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  };
  write(
    ".gitignore",
    [
      ".env.*",
      "!.env.example",
      "**/*secret*",
      "data/",
      "vendor-repos/",
      "build-cache/",
      ".obsidian/",
      "logs/*",
      "!logs/keep.md",
      "node_modules",
    ].join("\n")
  );
  write(".obsidian/app.json", "{}");
  write(".git/HEAD", "ref: refs/heads/main\n");
  write("Home.md", "# Home");
  write("projects/app/notes.md", "status: active");
  write("projects/secret-token.md", "nope");
  write("projects/node_modules/pkg/index.js", "nope");
  write("logs/drop.md", "drop");
  write("logs/keep.md", "keep");
  write("build-cache/report.json", "{}");
  for (let i = 0; i < 15; i++) {
    write(`vendor-repos/repo-${i}/.git/HEAD`, "ref: refs/heads/main\n");
    write(`vendor-repos/repo-${i}/README.md`, "repo");
    write(`data/bucket-${i}/dump.md`, "huge");
  }
  // Symlink pointing to data/
  fs.symlinkSync(path.join(root, "data"), path.join(root, "data-link"));
  return root;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("macOS: skips scanning & OS-watching excluded dirs and ignores live writes inside them", async () => {
  const vault = makeTempVault();
  const adapter = new MockNodeFSAdapter(vault, { recursive: true, insensitive: true });
  const matcher = new IgnoreMatcher(
    [{ label: ".gitignore", content: fs.readFileSync(path.join(vault, ".gitignore"), "utf8") }],
    ".obsidian"
  );
  const patch = installEarlyExclude(adapter, matcher, {
    platform: "darwin",
    scopeMacOsWatchers: true,
  });

  try {
    assert.equal(patch.stats.status, "active");
    await adapter.watch(() => {});

    // 1. readdir MUST NEVER enter data/, vendor-repos/, build-cache/, or projects/node_modules/
    for (const dir of adapter.readdirCalls) {
      const rel = path.relative(vault, dir);
      assert.equal(
        rel.startsWith("data") && !rel.startsWith("data-link"),
        false,
        `Should never readdir ${rel}`
      );
      assert.equal(rel.startsWith("vendor-repos"), false, `Should never readdir ${rel}`);
      assert.equal(rel.startsWith("build-cache"), false, `Should never readdir ${rel}`);
      assert.equal(rel.includes("node_modules"), false, `Should never readdir ${rel}`);
    }

    // 2. Indexed files contain ONLY allowed entries
    const keys = Object.keys(adapter.files).sort();
    assert.deepEqual(keys, [
      "/",
      "Home.md",
      "logs",
      "logs/keep.md",
      "projects",
      "projects/app",
      "projects/app/notes.md",
    ]);

    // 3. OS-level watchers on macOS only cover root (non-recursive), .obsidian, projects, logs
    const watchedRel = adapter.watchCalls.map((c) => ({
      rel: path.relative(vault, c.path) || "/",
      recursive: c.opts.recursive,
    }));
    const rootWatch = watchedRel.find((w) => w.rel === "/");
    assert.ok(rootWatch, "root watcher must exist");
    assert.equal(rootWatch.recursive, false, "root watcher must be non-recursive on macOS");
    assert.ok(watchedRel.some((w) => w.rel === ".obsidian" && w.recursive === true));
    assert.ok(watchedRel.some((w) => w.rel === "projects" && w.recursive === true));
    assert.ok(watchedRel.some((w) => w.rel === "logs" && w.recursive === true));
    assert.equal(watchedRel.some((w) => w.rel === "data"), false);
    assert.equal(watchedRel.some((w) => w.rel === "vendor-repos"), false);
    assert.equal(watchedRel.some((w) => w.rel === "build-cache"), false);
    assert.equal(watchedRel.some((w) => w.rel === ".git"), false);
    assert.equal(patch.stats.scopedMacOsWatchActive, true);
    assert.ok(patch.stats.unwatchedTopLevelDirs.includes("data"));
    assert.ok(patch.stats.unwatchedTopLevelDirs.includes("vendor-repos"));
    assert.ok(patch.stats.unwatchedTopLevelDirs.includes("build-cache"));
    assert.ok(patch.stats.skippedDirs >= 3);
    assert.ok(patch.stats.skippedEntriesBeforeStat >= 1); // node_modules, secret-token, etc.

    // 4. Verify live OS writes inside excluded folders emit ZERO watcher/reconcile/event activity
    adapter.events.length = 0;
    adapter.onFileChangeCalls.length = 0;
    adapter.reconcileFileCalls.length = 0;
    const droppedBefore = patch.stats.droppedWatchEvents;

    fs.writeFileSync(path.join(vault, "vendor-repos/repo-0/live.js"), "change");
    fs.writeFileSync(path.join(vault, "data/bucket-0/live.md"), "change");
    fs.writeFileSync(path.join(vault, "build-cache/live.json"), "{}");
    await sleep(250);

    assert.equal(adapter.reconcileFileCalls.length, 0, "excluded writes must never trigger reconcileFile");
    assert.equal(
      adapter.events.filter((e) => e.path?.includes("vendor-repos") || e.path?.startsWith("data/") || e.path?.startsWith("build-cache")).length,
      0
    );

    // 5. Nested ignored file inside a watched folder (`projects/secret-new.md`) is dropped in onFileChange
    // before setTimeout / reconcileFile / readdir / lstat!
    const readdirBefore = adapter.readdirCalls.length;
    fs.writeFileSync(path.join(vault, "projects/secret-new.md"), "secret");
    await sleep(250);
    assert.equal(adapter.reconcileFileCalls.length, 0, "nested ignored file must be dropped before reconcileFile");
    assert.equal(adapter.readdirCalls.length, readdirBefore, "nested ignored file must not trigger readdir");
    assert.ok(patch.stats.droppedWatchEvents > droppedBefore, "droppedWatchEvents should increment");
    assert.equal(Object.hasOwn(adapter.files, "projects/secret-new.md"), false);

    // 6. Real allowed edit inside watched folder DOES trigger modify!
    fs.writeFileSync(path.join(vault, "projects/app/notes.md"), "status: updated-now");
    await sleep(250);
    assert.ok(
      adapter.events.some((e) => e.type === "modified" && e.path === "projects/app/notes.md"),
      "allowed edit must emit modified event"
    );

    // 7. New top-level allowed folder gets watched & indexed!
    fs.mkdirSync(path.join(vault, "notes"));
    fs.writeFileSync(path.join(vault, "notes/hello.md"), "# Hello");
    await sleep(350);
    assert.ok(Object.hasOwn(adapter.files, "notes/hello.md"), "new top-level folder must be indexed");
    assert.ok(Object.hasOwn(adapter.watchers, "notes"), "new top-level folder must get a watcher");

    // 8. Clean dispose restores prototype behavior (no leftover own properties).
    patch.dispose();
    assert.equal(patch.stats.status, "disposed");
    assert.equal(Object.hasOwn(adapter, "onFileChange"), false);
    assert.equal(Object.hasOwn(adapter, "startWatchPath"), false);
    assert.equal(Object.hasOwn(adapter, "listRecursive"), false);
  } finally {
    adapter.stopWatch();
    patch.dispose();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test("Linux mode (non-recursive): skips startWatchPath on excluded folders", async () => {
  const vault = makeTempVault();
  const adapter = new MockNodeFSAdapter(vault, { recursive: false, insensitive: false });
  const matcher = new IgnoreMatcher([{ label: "inline", content: "data/\nvendor-repos/\nbuild-cache/\nnode_modules\n**/*secret*" }], ".obsidian");
  const patch = installEarlyExclude(adapter, matcher, {
    platform: "linux",
    scopeMacOsWatchers: true,
  });

  try {
    await adapter.watch(() => {});
    const watchedRel = adapter.watchCalls.map((c) => path.relative(vault, c.path) || "/");
    assert.equal(watchedRel.includes("data"), false);
    assert.equal(watchedRel.includes("vendor-repos"), false);
    assert.equal(watchedRel.includes("build-cache"), false);
    assert.equal(watchedRel.includes("projects"), true);
    assert.equal(patch.stats.scopedMacOsWatchActive, false);
  } finally {
    adapter.stopWatch();
    patch.dispose();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test("fails loudly with unsupported status when adapter shape changes", () => {
  const reasons = findUnsupportedAdapterReasons({ basePath: "/vault" });
  assert.ok(reasons.length > 0);
  const res = installEarlyExclude({ basePath: "/vault" }, new IgnoreMatcher([]), {
    platform: "darwin",
    scopeMacOsWatchers: true,
  });
  assert.equal(res.stats.status, "unsupported");
  assert.ok(res.stats.errorMessage);
});

test("symlink pointing to ignored directory does not leak ignored subtree when target path is matched", async () => {
  const vault = makeTempVault();
  // Explicitly ignore data-link/ too and verify it never recurses
  const adapter = new MockNodeFSAdapter(vault, { recursive: true, insensitive: true });
  const matcher = new IgnoreMatcher(
    [{ label: ".gitignore", content: "data/\ndata-link/\nvendor-repos/\nbuild-cache/\n.obsidian/\n" }],
    ".obsidian"
  );
  const patch = installEarlyExclude(adapter, matcher, {
    platform: "darwin",
    scopeMacOsWatchers: true,
  });

  try {
    await adapter.watch(() => {});
    assert.equal(Object.hasOwn(adapter.files, "data-link"), false);
    assert.equal(Object.hasOwn(adapter.files, "data-link/bucket-0/dump.md"), false);
  } finally {
    adapter.stopWatch();
    patch.dispose();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});
