import type { IgnoreMatcher } from "./matcher.ts";
import { cleanVaultPath, isDotHidden } from "./paths.ts";

export type PatchStatus = "active" | "late-load" | "unsupported" | "error" | "disposed";

export interface WatchHandle {
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface WatchEntry {
  watcher: WatchHandle;
  resolvedPath: string;
}

export interface DirEntryLike {
  name: string;
  isDirectory(): boolean;
}

export interface AdapterLike {
  basePath: string;
  files: Record<string, { type: string; realpath: string } | undefined>;
  watchers: Record<string, WatchEntry | undefined>;
  handler: ((...args: unknown[]) => unknown) | null;
  fs: {
    watch(
      path: string,
      options: { persistent: boolean; encoding: string; recursive: boolean }
    ): WatchHandle;
  };
  fsPromises: {
    readdir(
      path: string,
      options?: { withFileTypes?: boolean }
    ): Promise<Array<string | DirEntryLike>>;
    realpath(path: string): Promise<string>;
    lstat(path: string): Promise<{ isDirectory(): boolean }>;
    stat?(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
  };
  getFullPath(path: string): string;
  getFullRealPath(path: string): string;
  getRealPath(path: string): string;
  listRecursive(realPath: string): Promise<void>;
  listRecursiveChild(parentRealPath: string, name: string): Promise<void>;
  reconcileFile(realPath: string, normalizedPath: string, skipTimeout?: boolean): Promise<void>;
  reconcileFileInternal(realPath: string, normalizedPath: string): Promise<void>;
  reconcileFolderCreation(realPath: string, normalizedPath: string): Promise<void>;
  reconcileFileCreation(realPath: string, normalizedPath: string, stats: unknown): Promise<void>;
  reconcileSymbolicLinkCreation(realPath: string, normalizedPath: string): Promise<void>;
  onFileChange(rawPath: string): void;
  startWatchPath(virtualPath: string): Promise<void>;
  stopWatchPath(virtualPath: string): void;
  trigger(type: string, path?: unknown, oldPath?: unknown, stat?: unknown): unknown;
}

export interface RuntimeStats {
  status: PatchStatus;
  errorMessage?: string;
  skippedEntriesBeforeStat: number;
  skippedDirs: number;
  skippedFiles: number;
  skippedSymlinks: number;
  skippedWatches: number;
  droppedWatchEvents: number;
  droppedTriggerEvents: number;
  scopedMacOsWatchActive: boolean;
  watchedTopLevelDirs: string[];
  unwatchedTopLevelDirs: string[];
}

export interface InstallOptions {
  platform: string;
  scopeMacOsWatchers: boolean;
  debugLog?: boolean;
  logger?: (...args: unknown[]) => void;
}

export interface PatchHandle {
  readonly stats: RuntimeStats;
  dispose(): void;
}

const REQUIRED_ADAPTER_METHODS = [
  "getFullPath",
  "getFullRealPath",
  "getRealPath",
  "listRecursive",
  "listRecursiveChild",
  "reconcileFile",
  "reconcileFileInternal",
  "reconcileFolderCreation",
  "reconcileFileCreation",
  "reconcileSymbolicLinkCreation",
  "onFileChange",
  "startWatchPath",
  "stopWatchPath",
  "trigger",
] as const;

export function findUnsupportedAdapterReasons(adapter: unknown): string[] {
  const reasons: string[] = [];
  if (!adapter || typeof adapter !== "object") {
    return ["vault.adapter is not an object"];
  }
  const obj = adapter as Record<string, unknown>;
  if (typeof obj.basePath !== "string" || !obj.basePath) {
    reasons.push("missing adapter.basePath string");
  }
  if (!obj.files || typeof obj.files !== "object") {
    reasons.push("missing adapter.files map");
  }
  if (!obj.watchers || typeof obj.watchers !== "object") {
    reasons.push("missing adapter.watchers map");
  }
  const fsObj = obj.fs as Record<string, unknown> | undefined;
  if (!fsObj || typeof fsObj.watch !== "function") {
    reasons.push("missing adapter.fs.watch()");
  }
  const fsPromises = obj.fsPromises as Record<string, unknown> | undefined;
  if (
    !fsPromises ||
    typeof fsPromises.readdir !== "function" ||
    typeof fsPromises.realpath !== "function" ||
    typeof fsPromises.lstat !== "function"
  ) {
    reasons.push("missing adapter.fsPromises.{readdir,realpath,lstat}");
  }
  for (const key of REQUIRED_ADAPTER_METHODS) {
    if (typeof obj[key] !== "function") {
      reasons.push(`missing adapter.${key}()`);
      continue;
    }
    const ownDesc = Object.getOwnPropertyDescriptor(obj, key);
    if (ownDesc) {
      if (!ownDesc.configurable) {
        reasons.push(`adapter.${key} is not configurable`);
      }
    } else if (!Object.isExtensible(obj)) {
      reasons.push(`adapter is not extensible (cannot patch ${key})`);
    }
  }
  return reasons;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Checks `normalizedPath` and (when distinct) `realPath` against `predicate`.
 * Checking both prevents ignored paths from leaking through NFD names or
 * symlink-resolved real paths.
 */
function matchesEitherPath(
  predicate: (path: string) => boolean,
  realPath: unknown,
  normalizedPath: unknown
): boolean {
  const normClean = typeof normalizedPath === "string" ? cleanVaultPath(normalizedPath) : "";
  const realClean = typeof realPath === "string" ? cleanVaultPath(realPath) : "";
  if (normClean && predicate(normClean)) return true;
  if (realClean && realClean !== normClean && predicate(realClean)) return true;
  return false;
}

export function installEarlyExclude(
  adapterObj: unknown,
  matcher: IgnoreMatcher,
  options: InstallOptions
): PatchHandle {
  const stats: RuntimeStats = {
    status: "active",
    skippedEntriesBeforeStat: 0,
    skippedDirs: 0,
    skippedFiles: 0,
    skippedSymlinks: 0,
    skippedWatches: 0,
    droppedWatchEvents: 0,
    droppedTriggerEvents: 0,
    scopedMacOsWatchActive: false,
    watchedTopLevelDirs: [],
    unwatchedTopLevelDirs: [],
  };

  const reasons = findUnsupportedAdapterReasons(adapterObj);
  if (reasons.length > 0) {
    stats.status = "unsupported";
    stats.errorMessage = reasons.join("; ");
    return { stats, dispose: () => {} };
  }

  const adapter = adapterObj as AdapterLike;
  const log = options.debugLog
    ? (options.logger ?? ((...args: unknown[]) => console.debug("[early-exclude]", ...args)))
    : () => {};

  let active = true;
  const restores: Array<() => void> = [];

  function wrap<K extends keyof AdapterLike>(
    key: K,
    build: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown
  ): void {
    const obj = adapter as unknown as Record<string, unknown>;
    const ownDescriptor = Object.getOwnPropertyDescriptor(obj, key);
    const original = obj[key] as (...args: unknown[]) => unknown;
    const wrapper = build(original);

    Object.defineProperty(obj, key, {
      configurable: true,
      writable: true,
      enumerable: ownDescriptor ? ownDescriptor.enumerable : false,
      value: wrapper,
    });

    restores.push(() => {
      if (Object.getOwnPropertyDescriptor(obj, key)?.value !== wrapper) return;
      if (ownDescriptor) {
        Object.defineProperty(obj, key, ownDescriptor);
      } else {
        delete obj[key];
      }
    });
  }

  async function resolveRealOrFallback(fullPath: string): Promise<string> {
    try {
      return await adapter.fsPromises.realpath(fullPath);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== "ENOENT") {
        log("realpath failed:", fullPath, err);
      }
      return fullPath;
    }
  }

  async function attachRecursiveWatcher(dirKey: string): Promise<boolean> {
    if (!active || hasOwn(adapter.watchers, dirKey)) return false;
    const fullPath = adapter.getFullPath(dirKey);
    const resolvedPath = await resolveRealOrFallback(fullPath);
    if (!active || hasOwn(adapter.watchers, dirKey)) return false;
    try {
      const watcher = adapter.fs.watch(fullPath, {
        persistent: false,
        encoding: "utf8",
        recursive: true,
      });
      watcher.on("change", (_eventType, filename) => {
        if (typeof filename !== "string" || !filename) return;
        const rel = cleanVaultPath(`${dirKey}/${filename}`);
        if (!rel) return;
        adapter.onFileChange(rel);
      });
      watcher.on("error", () => {
        adapter.onFileChange(dirKey);
      });
      adapter.watchers[dirKey] = { watcher, resolvedPath };
      if (!stats.watchedTopLevelDirs.includes(dirKey)) {
        stats.watchedTopLevelDirs.push(dirKey);
      }
      return true;
    } catch (err) {
      log("failed to attach recursive watcher:", dirKey, err);
      return false;
    }
  }

  async function maybeAttachNewTopLevelWatcher(name: string): Promise<void> {
    if (!active || !stats.scopedMacOsWatchActive) return;
    if (!name || name.includes("/")) return;
    if (hasOwn(adapter.watchers, name)) return;
    const isConfig = name === matcher.configDir;
    if (!isConfig && (isDotHidden(name) || matcher.shouldSkipDirectory(name))) {
      return;
    }
    try {
      const fullPath = adapter.getFullPath(name);
      const st = await adapter.fsPromises.lstat(fullPath);
      if (st.isDirectory()) {
        await attachRecursiveWatcher(name);
        log("attached watcher for new top-level dir:", name);
      }
    } catch {
      // File may have been deleted before lstat; ignore.
    }
  }

  async function setupScopedMacOsRootWatch(): Promise<boolean> {
    if (hasOwn(adapter.watchers, "/")) return true;
    const rootFullPath = adapter.getFullPath("/");
    const rootResolvedPath = await resolveRealOrFallback(rootFullPath);
    if (!active || hasOwn(adapter.watchers, "/")) return true;

    let rootWatcher: WatchHandle;
    try {
      rootWatcher = adapter.fs.watch(rootFullPath, {
        persistent: false,
        encoding: "utf8",
        recursive: false,
      });
    } catch (err) {
      log("non-recursive root watch failed, falling back:", err);
      return false;
    }

    rootWatcher.on("change", (_eventType, filename) => {
      if (typeof filename !== "string" || !filename) return;
      const rel = cleanVaultPath(filename);
      if (!rel) return;
      void maybeAttachNewTopLevelWatcher(rel);
      adapter.onFileChange(rel);
    });
    rootWatcher.on("error", () => {
      adapter.onFileChange("/");
    });
    adapter.watchers["/"] = { watcher: rootWatcher, resolvedPath: rootResolvedPath };
    stats.scopedMacOsWatchActive = true;
    stats.watchedTopLevelDirs = [];
    stats.unwatchedTopLevelDirs = [];

    let entries: Array<string | DirEntryLike>;
    try {
      entries = await adapter.fsPromises.readdir(rootFullPath, { withFileTypes: true });
    } catch (err) {
      log("failed to list root for scoped watchers:", err);
      return true;
    }

    const dirNames: string[] = [];
    for (const entry of entries) {
      if (typeof entry === "string") {
        try {
          const st = await adapter.fsPromises.lstat(adapter.getFullPath(entry));
          if (st.isDirectory()) dirNames.push(entry);
        } catch {
          // Ignore disappeared entry.
        }
      } else if (entry.isDirectory()) {
        dirNames.push(entry.name);
      }
    }

    for (const rawName of dirNames) {
      const name = cleanVaultPath(rawName);
      if (!name) continue;
      const shouldWatch =
        name === matcher.configDir ||
        (!isDotHidden(name) && !matcher.shouldSkipDirectory(name));
      if (shouldWatch) {
        await attachRecursiveWatcher(name);
      } else {
        stats.unwatchedTopLevelDirs.push(name);
      }
    }

    // Handle nested custom configDir (e.g. ".config/obsidian") explicitly.
    if (matcher.configDir.includes("/") && !hasOwn(adapter.watchers, matcher.configDir)) {
      await attachRecursiveWatcher(matcher.configDir);
    }

    log("scoped macOS watchers active", {
      watched: stats.watchedTopLevelDirs,
      unwatched: stats.unwatchedTopLevelDirs,
    });
    return true;
  }

  try {
    // 1. OS-level watcher scoping (macOS top-level split; Linux skips ignored subtrees).
    wrap("startWatchPath", (original) => {
      return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
        if (!active || this !== adapter) return original.apply(this, args);
        const rawTarget = typeof args[0] === "string" ? args[0] : "";
        const clean = cleanVaultPath(rawTarget);

        if (clean === "" && options.platform === "darwin" && options.scopeMacOsWatchers) {
          const ok = await setupScopedMacOsRootWatch();
          if (ok) return;
          stats.scopedMacOsWatchActive = false;
        }

        if (clean !== "" && matcher.shouldSkipDirectory(clean)) {
          stats.skippedWatches++;
          log("skipped watch:", clean);
          return;
        }
        return original.apply(this, args);
      };
    });

    // 2. Drop watcher events before setTimeout / queue / trigger("raw") / readdir / lstat.
    wrap("onFileChange", (original) => {
      return function (this: AdapterLike, ...args: unknown[]): unknown {
        if (!active || this !== adapter) return original.apply(this, args);
        const rawPath = typeof args[0] === "string" ? args[0] : "";
        const clean = cleanVaultPath(rawPath);
        if (
          clean &&
          !hasOwn(adapter.files, clean) &&
          matcher.shouldDropWatcherEvent(clean)
        ) {
          stats.droppedWatchEvents++;
          log("dropped watch event:", clean);
          return;
        }
        return original.apply(this, args);
      };
    });

    // 3. Skip scanning entire ignored directories.
    wrap("listRecursive", (original) => {
      return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
        if (!active || this !== adapter) return original.apply(this, args);
        const clean = cleanVaultPath(typeof args[0] === "string" ? args[0] : "");
        if (clean && matcher.shouldSkipDirectory(clean)) {
          stats.skippedDirs++;
          log("skipped listRecursive:", clean);
          return;
        }
        return original.apply(this, args);
      };
    });

    // 4. Skip entries before lstat when both file & dir verdicts ignore them (or ancestor is ignored).
    wrap("listRecursiveChild", (original) => {
      return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
        if (!active || this !== adapter) return original.apply(this, args);
        const parent = typeof args[0] === "string" ? args[0] : "";
        const name = typeof args[1] === "string" ? args[1] : "";
        const child = cleanVaultPath(parent === "" ? name : `${parent}/${name}`);
        if (child && matcher.shouldSkipUnknownEntry(child)) {
          stats.skippedEntriesBeforeStat++;
          log("skipped child before lstat:", child);
          return;
        }
        return original.apply(this, args);
      };
    });

    // 5. Block direct reconcileFile / reconcileFileInternal (prevents ancestor readdir walk on macOS).
    for (const methodName of ["reconcileFile", "reconcileFileInternal"] as const) {
      wrap(methodName, (original) => {
        return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
          if (!active || this !== adapter) return original.apply(this, args);
          const normClean = typeof args[1] === "string" ? cleanVaultPath(args[1]) : typeof args[0] === "string" ? cleanVaultPath(args[0]) : "";
          const cached = normClean ? adapter.files[normClean] : undefined;
          const shouldSkip =
            matchesEitherPath((p) => matcher.shouldDropWatcherEvent(p), args[0], args[1]) ||
            (cached?.type === "file" &&
              matchesEitherPath((p) => matcher.shouldIgnoreFile(p), args[0], args[1]));
          if (shouldSkip && !cached) {
            stats.droppedWatchEvents++;
            log(`skipped ${methodName}:`, normClean);
            return;
          }
          return original.apply(this, args);
        };
      });
    }

    // 6. Block folder creation / recursion (catches trailing-slash rules like `data/` after 1 lstat).
    wrap("reconcileFolderCreation", (original) => {
      return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
        if (!active || this !== adapter) return original.apply(this, args);
        if (matchesEitherPath((p) => matcher.shouldSkipDirectory(p), args[0], args[1])) {
          stats.skippedDirs++;
          log("skipped folder creation:", args[1] ?? args[0]);
          return;
        }
        return original.apply(this, args);
      };
    });

    // 7. Block file creation / modification indexing.
    wrap("reconcileFileCreation", (original) => {
      return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
        if (!active || this !== adapter) return original.apply(this, args);
        if (matchesEitherPath((p) => matcher.shouldIgnoreFile(p), args[0], args[1])) {
          stats.skippedFiles++;
          log("skipped file creation:", args[1] ?? args[0]);
          return;
        }
        return original.apply(this, args);
      };
    });

    // 8. Block symlink resolution when symlink path OR its in-vault target is ignored.
    wrap("reconcileSymbolicLinkCreation", (original) => {
      return async function (this: AdapterLike, ...args: unknown[]): Promise<unknown> {
        if (!active || this !== adapter) return original.apply(this, args);
        if (matchesEitherPath((p) => matcher.shouldSkipUnknownEntry(p), args[0], args[1])) {
          stats.skippedSymlinks++;
          log("skipped symlink:", args[1] ?? args[0]);
          return;
        }
        const realArg = typeof args[0] === "string" ? args[0] : "";
        if (realArg) {
          try {
            const fullPath = adapter.getFullRealPath(realArg);
            const [targetAbs, baseAbs] = await Promise.all([
              adapter.fsPromises.realpath(fullPath),
              resolveRealOrFallback(adapter.basePath),
            ]);
            const basePrefix = baseAbs.endsWith("/") ? baseAbs : baseAbs + "/";
            if (targetAbs.startsWith(basePrefix)) {
              const targetRel = cleanVaultPath(targetAbs.slice(basePrefix.length));
              if (targetRel && matcher.shouldSkipUnknownEntry(targetRel)) {
                stats.skippedSymlinks++;
                log("skipped symlink to ignored target:", realArg, "->", targetRel);
                return;
              }
              if (targetRel && typeof adapter.fsPromises.stat === "function") {
                const targetStat = await adapter.fsPromises.stat(fullPath);
                if (
                  (targetStat.isDirectory() && matcher.shouldSkipDirectory(targetRel)) ||
                  (targetStat.isFile() && matcher.shouldIgnoreFile(targetRel))
                ) {
                  stats.skippedSymlinks++;
                  log("skipped symlink to ignored target:", realArg, "->", targetRel);
                  return;
                }
              }
            }
          } catch {
            // Broken or unreadable symlink; let Obsidian handle ENOENT normally.
          }
        }
        return original.apply(this, args);
      };
    });

    // 9. Defense-in-depth event suppression on adapter.trigger.
    wrap("trigger", (original) => {
      return function (this: AdapterLike, ...args: unknown[]): unknown {
        if (!active || this !== adapter) return original.apply(this, args);
        const type = args[0];
        const pathArg = args[1];
        if (typeof pathArg === "string") {
          const clean = cleanVaultPath(pathArg);
          if (clean) {
            if (
              (type === "folder-created" && matcher.shouldSkipDirectory(clean)) ||
              ((type === "file-created" || type === "modified") &&
                matcher.shouldIgnoreFile(clean)) ||
              (type === "raw" && matcher.shouldDropWatcherEvent(clean))
            ) {
              stats.droppedTriggerEvents++;
              return;
            }
          }
        }
        return original.apply(this, args);
      };
    });
  } catch (err) {
    active = false;
    for (const restore of restores.reverse()) {
      try {
        restore();
      } catch {
        // Ignore restore errors during failed install rollback.
      }
    }
    stats.status = "error";
    stats.errorMessage = err instanceof Error ? err.message : String(err);
    return { stats, dispose: () => {} };
  }

  return {
    stats,
    dispose(): void {
      if (!active) return;
      active = false;
      stats.status = "disposed";
      for (const restore of restores.reverse()) {
        try {
          restore();
        } catch {
          // Another plugin may have wrapped on top of us; leave it intact.
        }
      }
    },
  };
}
