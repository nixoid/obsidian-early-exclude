export interface EarlyExcludeSettings {
  patterns: string;
  useGitignore: boolean;
  useObsidianIgnore: boolean;
  scopeMacOsWatchers: boolean;
  debugLog: boolean;
}

export const DEFAULT_SETTINGS: EarlyExcludeSettings = {
  patterns: "",
  useGitignore: true,
  useObsidianIgnore: true,
  scopeMacOsWatchers: true,
  debugLog: false,
};

export function normalizeSettings(raw: unknown): EarlyExcludeSettings {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    patterns: typeof input.patterns === "string" ? input.patterns : DEFAULT_SETTINGS.patterns,
    useGitignore:
      typeof input.useGitignore === "boolean" ? input.useGitignore : DEFAULT_SETTINGS.useGitignore,
    useObsidianIgnore:
      typeof input.useObsidianIgnore === "boolean"
        ? input.useObsidianIgnore
        : DEFAULT_SETTINGS.useObsidianIgnore,
    scopeMacOsWatchers:
      typeof input.scopeMacOsWatchers === "boolean"
        ? input.scopeMacOsWatchers
        : DEFAULT_SETTINGS.scopeMacOsWatchers,
    debugLog: typeof input.debugLog === "boolean" ? input.debugLog : DEFAULT_SETTINGS.debugLog,
  };
}
