import test from "node:test";
import assert from "node:assert/strict";
import { IgnoreMatcher } from "../dist-test/matcher.mjs";
import { installMetadataCachePatch } from "../dist-test/metadata-patch.mjs";

test("bulk-clears stale IndexedDB cache when >= 200 ignored entries exist from a prior freeze", async () => {
  const fileCache = { "Home.md": { mtime: 1, size: 10, hash: "h0" } };
  const metadataCache = { h0: {} };
  for (let i = 0; i < 500; i++) {
    fileCache[`vendor-repos/repo-${i}/README.md`] = { mtime: 1, size: 10, hash: `r${i}` };
    metadataCache[`r${i}`] = {};
  }

  let clearCalls = 0;
  let updateRelatedCalls = 0;
  let deletePathCalls = 0;

  const mc = {
    fileCache,
    metadataCache,
    resolvedLinks: {},
    unresolvedLinks: {},
    async preload() {},
    async clear() {
      clearCalls++;
    },
    updateRelatedLinks() {
      updateRelatedCalls++;
    },
    getCachedFiles() {
      return Object.keys(this.fileCache);
    },
    queueFileForLinkResolution() {},
    async initialize() {
      await this.preload();
      for (const p of Object.keys(this.fileCache)) {
        if (p !== "Home.md") {
          deletePathCalls++;
          delete this.fileCache[p];
          this.updateRelatedLinks([p.split("/").pop()]);
        }
      }
    },
  };

  const matcher = new IgnoreMatcher([{ label: ".gitignore", content: "vendor-repos/\n" }]);
  const handle = installMetadataCachePatch(mc, { getFileByPath: () => null }, matcher);
  assert.equal(handle.stats.patched, true);

  await mc.initialize();

  assert.equal(clearCalls, 1, "should clear bloated IndexedDB once");
  assert.equal(deletePathCalls, 0, "should not iterate deletePath on 500 stale entries");
  assert.equal(updateRelatedCalls, 0, "should never call O(N^2) updateRelatedLinks per stale file");
  assert.equal(handle.stats.clearedStaleCacheEntries, 500);

  handle.dispose();
  assert.equal(Object.hasOwn(mc, "initialize"), true); // was own property, restored
});

test("batches updateRelatedLinks into one Set-backed pass when < 200 entries are removed", async () => {
  const fileCache = {
    "Home.md": { mtime: 1, size: 10, hash: "h0" },
    "data/a.md": { mtime: 1, size: 10, hash: "h1" },
    "data/b.md": { mtime: 1, size: 10, hash: "h2" },
  };
  let originalUpdateCalls = 0;
  const queued = [];

  const mc = {
    fileCache,
    metadataCache: {},
    resolvedLinks: { "Home.md": { "data/a.md": 1 } },
    unresolvedLinks: {},
    async preload() {},
    async clear() {
      throw new Error("should not bulk clear below threshold");
    },
    updateRelatedLinks() {
      originalUpdateCalls++;
    },
    getCachedFiles() {
      return Object.keys(this.fileCache);
    },
    queueFileForLinkResolution(f) {
      queued.push(f);
    },
    async initialize() {
      await this.preload();
      for (const p of Object.keys(this.fileCache)) {
        if (p.startsWith("data/")) {
          delete this.fileCache[p];
          this.updateRelatedLinks([p.split("/").pop()]);
        }
      }
    },
  };

  const matcher = new IgnoreMatcher([{ label: ".gitignore", content: "data/\n" }]);
  const handle = installMetadataCachePatch(
    mc,
    { getFileByPath: (p) => (p === "Home.md" ? { path: "Home.md" } : null) },
    matcher
  );

  await mc.initialize();

  assert.equal(originalUpdateCalls, 0);
  assert.equal(handle.stats.batchedRelatedLinkNames, 2);
  assert.deepEqual(queued, [{ path: "Home.md" }]);
  handle.dispose();
});
