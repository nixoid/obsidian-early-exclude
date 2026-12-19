import ignore, { type Ignore } from "ignore";
import {
  ancestorDirs,
  cleanVaultPath,
  countPatternLines,
  isWithinDir,
  splitRuleLines,
} from "./paths.ts";

export interface IgnoreSource {
  label: string;
  content: string;
}

export type PathVerdict =
  | "protected"
  | "allowed"
  | "ignored-entry"
  | "ignored-dir"
  | "ignored-file"
  | "ignored-ancestor";

export interface PathExplanation {
  cleanPath: string;
  verdict: PathVerdict;
  detail: string;
}

/**
 * Gitignore-semantics matcher enforcing two hard invariants:
 * 1. The vault root ("") and `configDir` (typically ".obsidian") are never ignored,
 *    and no strict ancestor of `configDir` is skipped as a directory.
 * 2. Parent exclusion is final (real gitignore semantics): if a directory matches as
 *    ignored, no descendant can be re-included by a later `!` rule, so directory
 *    traversal and OS watching can always skip the subtree safely.
 */
export class IgnoreMatcher {
  public readonly configDir: string;
  public readonly ruleCount: number;
  public readonly loadedSources: string[];

  private readonly ig: Ignore;
  private readonly dirCache = new Map<string, boolean>();
  private readonly fileCache = new Map<string, boolean>();
  private readonly maxCacheEntries = 16384;

  public constructor(sources: IgnoreSource[], configDir = "") {
    this.configDir = cleanVaultPath(configDir);
    this.ig = ignore();
    this.loadedSources = [];

    let totalRules = 0;
    for (const source of sources) {
      if (!source.content) continue;
      const lines = splitRuleLines(source.content);
      const count = countPatternLines(source.content);
      if (count === 0) continue;
      this.ig.add(lines);
      this.loadedSources.push(`${source.label} (${count})`);
      totalRules += count;
    }
    this.ruleCount = totalRules;
  }

  public isProtectedPath(rawPath: string): boolean {
    const clean = cleanVaultPath(rawPath);
    if (!clean) return true;
    if (!this.configDir) return false;
    return isWithinDir(clean, this.configDir);
  }

  public isAncestorOfConfigDir(rawPath: string): boolean {
    const clean = cleanVaultPath(rawPath);
    if (!clean) return true;
    if (!this.configDir) return false;
    return this.configDir.startsWith(clean + "/");
  }

  /**
   * Returns true if `rawPath` (treated as a directory) or any strict ancestor
   * directory is ignored, meaning Obsidian can skip scanning and watching it entirely.
   */
  public shouldSkipDirectory(rawPath: string): boolean {
    const clean = cleanVaultPath(rawPath);
    if (!clean) return false;
    if (this.isProtectedPath(clean) || this.isAncestorOfConfigDir(clean)) {
      return false;
    }
    if (this.ruleCount === 0) return false;

    const cached = this.dirCache.get(clean);
    if (cached !== undefined) return cached;

    let ignored = false;
    for (const ancestor of ancestorDirs(clean)) {
      if (this.isIgnoredDirSingle(ancestor)) {
        ignored = true;
        break;
      }
    }
    if (!ignored) {
      ignored = this.isIgnoredDirSingle(clean);
    }

    this.setCache(this.dirCache, clean, ignored);
    return ignored;
  }

  /**
   * Returns true if `rawPath` (treated as a file) is ignored or lies inside
   * an ignored ancestor directory.
   */
  public shouldIgnoreFile(rawPath: string): boolean {
    const clean = cleanVaultPath(rawPath);
    if (!clean) return false;
    if (this.isProtectedPath(clean)) return false;
    if (this.ruleCount === 0) return false;

    const cached = this.fileCache.get(clean);
    if (cached !== undefined) return cached;

    let ignored = false;
    for (const ancestor of ancestorDirs(clean)) {
      if (this.isIgnoredDirSingle(ancestor)) {
        ignored = true;
        break;
      }
    }
    if (!ignored) {
      ignored = this.ig.ignores(clean);
    }

    this.setCache(this.fileCache, clean, ignored);
    return ignored;
  }

  /**
   * Returns true if an entry whose file-vs-directory type is not yet known
   * (before `lstat`) is definitely ignored either way, allowing us to skip `lstat`.
   * Note: for a trailing-slash rule like `data/`, `data` returns false here (so 1
   * `lstat` runs), while `data/sub` returns true (ancestor `data/` is ignored).
   */
  public shouldSkipUnknownEntry(rawPath: string): boolean {
    const clean = cleanVaultPath(rawPath);
    if (!clean) return false;
    if (this.isProtectedPath(clean) || this.isAncestorOfConfigDir(clean)) {
      return false;
    }
    if (this.ruleCount === 0) return false;

    for (const ancestor of ancestorDirs(clean)) {
      if (this.isIgnoredDirSingle(ancestor)) return true;
    }
    return this.isIgnoredDirSingle(clean) && this.ig.ignores(clean);
  }

  /**
   * Returns true if a watcher event for `rawPath` can be dropped immediately
   * in `onFileChange` before `setTimeout`, `queue()`, `readdir()`, or `lstat()`.
   */
  public shouldDropWatcherEvent(rawPath: string): boolean {
    return this.shouldSkipUnknownEntry(rawPath);
  }

  /**
   * Explains the matcher verdict for the settings tab path tester.
   */
  public explain(rawPath: string): PathExplanation {
    const clean = cleanVaultPath(rawPath);
    if (!clean) {
      return { cleanPath: "/", verdict: "protected", detail: "Vault root is always protected." };
    }
    if (this.isProtectedPath(clean)) {
      return {
        cleanPath: clean,
        verdict: "protected",
        detail: `Inside Obsidian config dir (${this.configDir}); always protected.`,
      };
    }
    if (this.isAncestorOfConfigDir(clean)) {
      return {
        cleanPath: clean,
        verdict: "protected",
        detail: `Ancestor of Obsidian config dir (${this.configDir}); cannot be skipped.`,
      };
    }
    if (this.ruleCount === 0) {
      return { cleanPath: clean, verdict: "allowed", detail: "No active ignore rules." };
    }

    for (const ancestor of ancestorDirs(clean)) {
      if (this.isIgnoredDirSingle(ancestor)) {
        return {
          cleanPath: clean,
          verdict: "ignored-ancestor",
          detail: `Parent directory "${ancestor}/" is ignored (skipped before scan & watch).`,
        };
      }
    }

    const asDir = this.isIgnoredDirSingle(clean);
    const asFile = this.ig.ignores(clean);
    if (asDir && asFile) {
      return {
        cleanPath: clean,
        verdict: "ignored-entry",
        detail: "Matched as both file and directory (skipped before lstat, scan & watch).",
      };
    }
    if (asDir) {
      return {
        cleanPath: clean,
        verdict: "ignored-dir",
        detail: "Matched as a directory (trailing-slash rule; 1 lstat checks type, subtree skipped & unwatched).",
      };
    }
    if (asFile) {
      return {
        cleanPath: clean,
        verdict: "ignored-file",
        detail: "Matched as a file (skipped from index; directory with same name would still be entered).",
      };
    }
    return { cleanPath: clean, verdict: "allowed", detail: "Not matched by any active rule." };
  }

  private isIgnoredDirSingle(cleanDirPath: string): boolean {
    if (!cleanDirPath) return false;
    if (this.isProtectedPath(cleanDirPath) || this.isAncestorOfConfigDir(cleanDirPath)) {
      return false;
    }
    return this.ig.ignores(cleanDirPath + "/");
  }

  private setCache(cache: Map<string, boolean>, key: string, value: boolean): void {
    if (cache.size >= this.maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  }
}
