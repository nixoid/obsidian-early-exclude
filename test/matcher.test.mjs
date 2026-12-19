import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { IgnoreMatcher } from "../dist-test/matcher.mjs";
import { cleanVaultPath, ancestorDirs, isDotHidden } from "../dist-test/paths.mjs";

test("path helpers normalize slashes, trailing slashes, and NFD to NFC", () => {
  const nfd = "cafe\u0301/note.md";
  assert.equal(cleanVaultPath(nfd), "café/note.md");
  assert.equal(cleanVaultPath("///a\\\\b//c/"), "a/b/c");
  assert.equal(cleanVaultPath("/"), "");
  assert.equal(cleanVaultPath("."), "");
  assert.deepEqual(ancestorDirs("a/b/c/d.md"), ["a", "a/b", "a/b/c"]);
  assert.equal(isDotHidden(".obsidian/app.json"), true);
  assert.equal(isDotHidden("projects/.git/config"), true);
  assert.equal(isDotHidden("projects/app/notes.md"), false);
});

test("monorepo-style .gitignore prunes data/, vendor-repos/, build-cache/ even with !.env.example", () => {
  const gitignore = `
.env
.env.*
!.env.example
**/*secret*
data/
vendor-repos/
build-cache/
archive-export.zip
.obsidian/
dashboard.html
`;
  const m = new IgnoreMatcher([{ label: ".gitignore", content: gitignore }], ".obsidian");

  assert.equal(m.ruleCount, 10);
  assert.equal(m.shouldSkipDirectory("data"), true);
  assert.equal(m.shouldSkipDirectory("data/nested/repo"), true);
  assert.equal(m.shouldIgnoreFile("data/file.md"), true);
  assert.equal(m.shouldIgnoreFile("data/.env.example"), true);
  assert.equal(m.shouldDropWatcherEvent("data/file.md"), true);
  assert.equal(m.shouldDropWatcherEvent("vendor-repos/repo-1/.git/index"), true);
  assert.equal(m.shouldSkipDirectory("build-cache"), true);
  assert.equal(m.shouldIgnoreFile("archive-export.zip"), true);
  assert.equal(m.shouldIgnoreFile("projects/my-secret-note.md"), true);
  assert.equal(m.shouldIgnoreFile(".env.example"), false);
  assert.equal(m.shouldIgnoreFile(".env.local"), true);
  assert.equal(m.shouldIgnoreFile("Home.md"), false);
  assert.equal(m.shouldSkipDirectory("projects"), false);

  // Trailing-slash rule `data/` leaves `data` itself as unknown before lstat,
  // so a regular file named `data` isn't mis-skipped, while `data/x` IS dropped.
  assert.equal(m.shouldSkipUnknownEntry("data"), false);
  assert.equal(m.shouldSkipUnknownEntry("data/anything"), true);

  // .obsidian is always protected even though `.obsidian/` is in .gitignore
  assert.equal(m.shouldSkipDirectory(".obsidian"), false);
  assert.equal(m.shouldIgnoreFile(".obsidian/app.json"), false);
  assert.equal(m.shouldDropWatcherEvent(".obsidian/plugins/early-exclude/data.json"), false);
  assert.equal(m.explain(".obsidian/app.json").verdict, "protected");
});

test("nested custom configDir prevents skipping its ancestor", () => {
  const m = new IgnoreMatcher([{ label: "test", content: ".config/\n*" }], ".config/obsidian");
  assert.equal(m.shouldSkipDirectory(".config"), false);
  assert.equal(m.shouldSkipDirectory(".config/obsidian"), false);
  assert.equal(m.shouldIgnoreFile(".config/obsidian/app.json"), false);
  assert.equal(m.shouldSkipDirectory(".config/other"), true);
  assert.equal(m.explain(".config").verdict, "protected");
});

test("real gitignore negation parity with `git check-ignore`", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ee-git-parity-"));
  try {
    const gitignore = [
      "data/",
      "!data/README.md",
      "logs/*",
      "!logs/keep.md",
      "bare_ignore",
      "*.tmp",
      ".env.*",
      "!.env.example",
    ].join("\n");
    fs.writeFileSync(path.join(tmp, ".gitignore"), gitignore + "\n");
    execFileSync("git", ["init", "-q"], { cwd: tmp });

    const cases = [
      { rel: "data/README.md", isDir: false },
      { rel: "data/other.md", isDir: false },
      { rel: "logs/drop.md", isDir: false },
      { rel: "logs/keep.md", isDir: false },
      { rel: "bare_ignore", isDir: false },
      { rel: "sub/note.tmp", isDir: false },
      { rel: ".env.local", isDir: false },
      { rel: ".env.example", isDir: false },
      { rel: "Home.md", isDir: false },
    ];

    const m = new IgnoreMatcher([{ label: ".gitignore", content: gitignore }], ".obsidian");

    for (const c of cases) {
      const full = path.join(tmp, c.rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "x");
      let gitIgnored = false;
      try {
        execFileSync("git", ["check-ignore", "-q", c.rel], { cwd: tmp });
        gitIgnored = true;
      } catch (err) {
        if (err.status === 1) gitIgnored = false;
        else throw err;
      }
      assert.equal(
        m.shouldIgnoreFile(c.rel),
        gitIgnored,
        `Mismatch vs git check-ignore for ${c.rel}: expected ${gitIgnored}`
      );
    }

    // logs/ itself is NOT skipped because only logs/* is excluded (so !logs/keep.md works)
    assert.equal(m.shouldSkipDirectory("logs"), false);
    assert.equal(m.shouldIgnoreFile("logs/drop.md"), true);
    assert.equal(m.shouldIgnoreFile("logs/keep.md"), false);
    // data/ IS skipped because parent exclusion is final in gitignore
    assert.equal(m.shouldSkipDirectory("data"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bare folder name skips before lstat; BOM and CRLF handled", () => {
  const content = "\uFEFF# comment\r\nnode_modules\r\n\r\nbuild/\r\n";
  const m = new IgnoreMatcher([{ label: ".obsidianignore", content }], ".obsidian");
  assert.equal(m.ruleCount, 2);
  assert.equal(m.shouldSkipUnknownEntry("node_modules"), true);
  assert.equal(m.shouldSkipUnknownEntry("pkg/node_modules"), true);
  assert.equal(m.shouldSkipUnknownEntry("build"), false);
  assert.equal(m.shouldSkipDirectory("build"), true);
  assert.equal(m.shouldSkipUnknownEntry("build/out.js"), true);
});
