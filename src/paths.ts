/**
 * Normalizes a vault-relative path to NFC, forward slashes, with no leading or
 * trailing slashes. Returns "" for the vault root ("", "/", or ".").
 */
export function cleanVaultPath(rawPath: string): string {
  if (!rawPath) return "";
  const normalized = rawPath
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .normalize("NFC");
  if (!normalized || normalized === ".") return "";
  return normalized;
}

/**
 * Returns every strict ancestor directory of a cleaned vault-relative path,
 * ordered from shallowest to deepest.
 * Example: "a/b/c.md" -> ["a", "a/b"]
 */
export function ancestorDirs(cleanPath: string): string[] {
  const result: string[] = [];
  let idx = cleanPath.indexOf("/");
  while (idx !== -1) {
    result.push(cleanPath.slice(0, idx));
    idx = cleanPath.indexOf("/", idx + 1);
  }
  return result;
}

/**
 * Returns true if `cleanPath` equals `dir` or is nested beneath `dir`.
 */
export function isWithinDir(cleanPath: string, dir: string): boolean {
  if (!dir) return true;
  return cleanPath === dir || cleanPath.startsWith(dir + "/");
}

/**
 * Returns true if any segment of `cleanPath` starts with ".".
 * Matches Obsidian's internal `hh()` hidden-file predicate.
 */
export function isDotHidden(cleanPath: string): boolean {
  if (!cleanPath) return false;
  const segments = cleanPath.split("/");
  for (const segment of segments) {
    if (segment.startsWith(".")) return true;
  }
  return false;
}

/**
 * Counts non-empty, non-comment lines in a gitignore-style rule block.
 */
export function countPatternLines(text: string): number {
  let count = 0;
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    count++;
  }
  return count;
}

/**
 * Splits a gitignore-style text block into lines (stripping BOM and CRLF).
 */
export function splitRuleLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/^\uFEFF/, "").split(/\r?\n/);
}
