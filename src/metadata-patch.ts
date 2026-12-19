import type { IgnoreMatcher } from "./matcher.ts";

export interface MetadataCacheLike {
  fileCache?: Record<string, unknown>;
  metadataCache?: Record<string, unknown>;
  resolvedLinks?: Record<string, Record<string, number> | undefined>;
  unresolvedLinks?: Record<string, Record<string, number> | undefined>;
  preload?(): Promise<void> | undefined;
  initialize?(): Promise<void>;
  clear?(): Promise<void>;
  updateRelatedLinks?(fileNames: string[]): void;
  getCachedFiles?(): string[];
  queueFileForLinkResolution?(file: unknown): void;
}

export interface VaultLike {
  getFileByPath?(path: string): unknown;
}

export interface MetadataPatchStats {
  patched: boolean;
  clearedStaleCacheEntries: number;
  batchedRelatedLinkNames: number;
}

export interface MetadataPatchHandle {
  readonly stats: MetadataPatchStats;
  dispose(): void;
}

const BULK_CLEAR_THRESHOLD = 200;

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

function hasMatchingBasename(
  linkMap: Record<string, number> | undefined,
  names: ReadonlySet<string>
): boolean {
  if (!linkMap) return false;
  for (const link of Object.keys(linkMap)) {
    if (names.has(basename(link).toLowerCase())) return true;
  }
  return false;
}

function clearRecord(obj: Record<string, unknown> | undefined): void {
  if (!obj) return;
  for (const key of Object.keys(obj)) {
    delete obj[key];
  }
}

/**
 * Prevents Obsidian's O(N²) freeze in `metadataCache.initialize()` when a vault
 * was previously indexed without Early Exclude (or when large folders are newly
 * added to `.gitignore`):
 * 1. Suspends per-file `updateRelatedLinks()` during `initialize()` and replays
 *    all collected basenames in a single O(cached) Set-backed pass at the end.
 * 2. If the preloaded IndexedDB `fileCache` contains >= 200 stale entries that
 *    are now ignored, clears the stale cache in one O(1) `clear()` transaction
 *    so Obsidian re-indexes only the active allowed files instead of issuing
 *    tens of thousands of individual `deletePath()` calls.
 */
export function installMetadataCachePatch(
  metadataCacheObj: unknown,
  vaultObj: unknown,
  matcher: IgnoreMatcher
): MetadataPatchHandle {
  const stats: MetadataPatchStats = {
    patched: false,
    clearedStaleCacheEntries: 0,
    batchedRelatedLinkNames: 0,
  };

  if (!metadataCacheObj || typeof metadataCacheObj !== "object") {
    return { stats, dispose: () => {} };
  }
  const mc = metadataCacheObj as MetadataCacheLike;
  const vault = (vaultObj && typeof vaultObj === "object" ? vaultObj : {}) as VaultLike;

  if (typeof mc.initialize !== "function" || typeof mc.updateRelatedLinks !== "function") {
    return { stats, dispose: () => {} };
  }

  const mcRec = mc as unknown as Record<string, unknown>;
  const initDesc = Object.getOwnPropertyDescriptor(mcRec, "initialize");
  if (initDesc && !initDesc.configurable) return { stats, dispose: () => {} };
  if (!initDesc && !Object.isExtensible(mc)) return { stats, dispose: () => {} };

  const originalInitialize = Reflect.get(mcRec, "initialize") as (this: MetadataCacheLike) => Promise<void>;
  let active = true;

  const wrappedInitialize = async function (this: MetadataCacheLike): Promise<void> {
    if (!active || this !== mc) {
      return originalInitialize.call(this);
    }

    const updateDesc = Object.getOwnPropertyDescriptor(mcRec, "updateRelatedLinks");
    const originalUpdate = Reflect.get(mcRec, "updateRelatedLinks") as (this: MetadataCacheLike, fileNames: string[]) => void;
    const collected = new Set<string>();
    let suspended = true;

    const collectUpdate = function (this: MetadataCacheLike, fileNames: string[]): void {
      if (!suspended) {
        originalUpdate.call(this, fileNames);
        return;
      }
      if (Array.isArray(fileNames)) {
        for (const name of fileNames) {
          if (typeof name === "string") collected.add(name);
        }
      }
    };

    Object.defineProperty(mcRec, "updateRelatedLinks", {
      configurable: true,
      writable: true,
      enumerable: updateDesc ? updateDesc.enumerable : false,
      value: collectUpdate,
    });

    try {
      if (typeof mc.preload === "function") {
        await mc.preload();
      }

      if (mc.fileCache && typeof mc.fileCache === "object") {
        let staleIgnored = 0;
        for (const cachedPath of Object.keys(mc.fileCache)) {
          if (matcher.shouldIgnoreFile(cachedPath)) {
            staleIgnored++;
          }
        }
        if (staleIgnored >= BULK_CLEAR_THRESHOLD && typeof mc.clear === "function") {
          await mc.clear();
          clearRecord(mc.fileCache);
          clearRecord(mc.metadataCache);
          clearRecord(mc.resolvedLinks);
          clearRecord(mc.unresolvedLinks);
          stats.clearedStaleCacheEntries = staleIgnored;
        }
      }

      await originalInitialize.call(mc);
    } finally {
      suspended = false;
      if (Object.getOwnPropertyDescriptor(mcRec, "updateRelatedLinks")?.value === collectUpdate) {
        if (updateDesc) {
          Object.defineProperty(mcRec, "updateRelatedLinks", updateDesc);
        } else {
          delete mcRec.updateRelatedLinks;
        }
      }
    }

    if (
      collected.size > 0 &&
      typeof mc.getCachedFiles === "function" &&
      typeof mc.queueFileForLinkResolution === "function" &&
      typeof vault.getFileByPath === "function"
    ) {
      stats.batchedRelatedLinkNames = collected.size;
      const resolvedNames = new Set<string>();
      const unresolvedNames = new Set<string>();
      for (const name of collected) {
        const lower = name.toLowerCase();
        resolvedNames.add(lower);
        unresolvedNames.add(lower);
        if (lower.endsWith(".md")) {
          unresolvedNames.add(lower.slice(0, -3));
        }
      }
      for (const cachedPath of mc.getCachedFiles()) {
        if (
          !hasMatchingBasename(mc.resolvedLinks?.[cachedPath], resolvedNames) &&
          !hasMatchingBasename(mc.unresolvedLinks?.[cachedPath], unresolvedNames)
        ) {
          continue;
        }
        const file = vault.getFileByPath(cachedPath);
        if (file) mc.queueFileForLinkResolution(file);
      }
    }
  };

  Object.defineProperty(mcRec, "initialize", {
    configurable: true,
    writable: true,
    enumerable: initDesc ? initDesc.enumerable : false,
    value: wrappedInitialize,
  });
  stats.patched = true;

  return {
    stats,
    dispose(): void {
      if (!active) return;
      active = false;
      if (Object.getOwnPropertyDescriptor(mcRec, "initialize")?.value === wrappedInitialize) {
        if (initDesc) {
          Object.defineProperty(mcRec, "initialize", initDesc);
        } else {
          delete mcRec.initialize;
        }
      }
    },
  };
}
