import {
  App,
  FileSystemAdapter,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  type SettingDefinitionItem,
} from "obsidian";
import { installEarlyExclude, type PatchHandle, type RuntimeStats } from "./adapter-patch.ts";
import { IgnoreMatcher, type IgnoreSource } from "./matcher.ts";
import { installMetadataCachePatch, type MetadataPatchHandle } from "./metadata-patch.ts";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  type EarlyExcludeSettings,
} from "./settings.ts";

interface FileSystemAdapterWithPromises extends FileSystemAdapter {
  fsPromises?: {
    readFile(path: string, encoding: string): Promise<string>;
  };
  getFullRealPath?(path: string): string;
}

async function readVaultFileIfExists(
  adapter: FileSystemAdapterWithPromises,
  relPath: string
): Promise<string> {
  try {
    if (
      adapter.fsPromises &&
      typeof adapter.fsPromises.readFile === "function" &&
      typeof adapter.getFullRealPath === "function"
    ) {
      return await adapter.fsPromises.readFile(adapter.getFullRealPath(relPath), "utf8");
    }
    if (await adapter.exists(relPath)) {
      return await adapter.read(relPath);
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== "ENOENT") {
      console.error(`[early-exclude] Failed to read ${relPath}:`, err);
    }
  }
  return "";
}

function detectPlatform(): string {
  if (Platform.isMacOS) return "darwin";
  if (Platform.isWin) return "win32";
  if (Platform.isLinux) return "linux";
  return typeof process !== "undefined" ? process.platform : "unknown";
}

export default class EarlyExcludePlugin extends Plugin {
  public settings: EarlyExcludeSettings = { ...DEFAULT_SETTINGS };
  public matcher: IgnoreMatcher = new IgnoreMatcher([]);
  public patchHandle: PatchHandle | null = null;
  public metadataPatchHandle: MetadataPatchHandle | null = null;
  public lateLoad = false;

  public override async onload(): Promise<void> {
    this.settings = normalizeSettings(await this.loadData());
    this.addSettingTab(new EarlyExcludeSettingTab(this.app, this));

    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) {
      new Notice("Desktop file system adapter is required.");
      return;
    }

    const adapter = this.app.vault.adapter as FileSystemAdapterWithPromises;
    const sources: IgnoreSource[] = [];

    if (this.settings.useGitignore) {
      const content = await readVaultFileIfExists(adapter, ".gitignore");
      if (content) sources.push({ label: ".gitignore", content });
    }
    if (this.settings.useObsidianIgnore) {
      const content = await readVaultFileIfExists(adapter, ".obsidianignore");
      if (content) sources.push({ label: ".obsidianignore", content });
    }
    if (this.settings.patterns.trim()) {
      sources.push({ label: "settings", content: this.settings.patterns });
    }

    this.matcher = new IgnoreMatcher(sources, this.app.vault.configDir);

    if (this.app.workspace.layoutReady) {
      this.lateLoad = true;
      new Notice(
        "Reload or reopen the vault so exclusions run before indexing and watching.",
        8000
      );
      return;
    }

    this.metadataPatchHandle = installMetadataCachePatch(
      this.app.metadataCache,
      this.app.vault,
      this.matcher
    );

    this.patchHandle = installEarlyExclude(adapter, this.matcher, {
      platform: detectPlatform(),
      scopeMacOsWatchers: this.settings.scopeMacOsWatchers,
      debugLog: this.settings.debugLog,
    });

    const stats = this.patchHandle.stats;
    if (stats.status === "unsupported" || stats.status === "error") {
      new Notice(
        `Exclusions inactive (${stats.status}): ${stats.errorMessage ?? "unknown error"}`,
        10000
      );
      console.error("[early-exclude]", stats.status, stats.errorMessage);
    } else if (this.settings.debugLog) {
      console.debug("[early-exclude] installed before vault.load()", {
        sources: this.matcher.loadedSources,
        ruleCount: this.matcher.ruleCount,
      });
    }

    this.addCommand({
      id: "reload-vault",
      name: "Reload vault to apply ignore changes",
      callback: () => {
        window.location.reload();
      },
    });
  }

  public override onunload(): void {
    this.patchHandle?.dispose();
    this.patchHandle = null;
    this.metadataPatchHandle?.dispose();
    this.metadataPatchHandle = null;
  }

  public async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  public getRuntimeStats(): RuntimeStats | null {
    return this.patchHandle?.stats ?? null;
  }
}

class EarlyExcludeSettingTab extends PluginSettingTab {
  private readonly plugin: EarlyExcludePlugin;

  public constructor(app: App, plugin: EarlyExcludePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  public override getControlValue(key: string): unknown {
    return this.plugin.settings[key as keyof EarlyExcludeSettings];
  }

  public override async setControlValue(key: string, value: unknown): Promise<void> {
    (this.plugin.settings as unknown as Record<string, unknown>)[key] = value;
    await this.plugin.saveSettings();
  }

  public override getSettingDefinitions(): SettingDefinitionItem[] {
    const configDir = this.app.vault.configDir;

    return [
      {
        id: "status",
        name: "Runtime status",
        searchable: false,
        render: (setting) => {
          setting.settingEl.empty();
          const statusBox = setting.settingEl.createDiv({ cls: "early-exclude-status" });
          const stats = this.plugin.getRuntimeStats();

          if (this.plugin.lateLoad) {
            statusBox.createDiv({
              text: "Status: Waiting for vault reload (enabled after initial vault scan).",
            });
          } else if (!stats) {
            statusBox.createDiv({
              text: "Status: Inactive (desktop adapter unavailable).",
            });
          } else if (stats.status !== "active") {
            statusBox.createDiv({
              text: `Status: ${stats.status} — ${stats.errorMessage ?? ""}`,
            });
          } else {
            statusBox.createDiv({
              text: `Status: Active | Sources: ${
                this.plugin.matcher.loadedSources.length > 0
                  ? this.plugin.matcher.loadedSources.join(", ")
                  : "none"
              }`,
            });
            statusBox.createDiv({
              text: `Skipped dirs: ${stats.skippedDirs} | Skipped pre-stat: ${stats.skippedEntriesBeforeStat} | Skipped files: ${stats.skippedFiles} | Dropped watch events: ${stats.droppedWatchEvents}`,
            });
            if (stats.scopedMacOsWatchActive) {
              statusBox.createDiv({
                text: `macOS watchers: ${stats.watchedTopLevelDirs.join(", ") || "(none)"} | Unwatched: ${stats.unwatchedTopLevelDirs.join(", ") || "(none)"}`,
              });
            }
          }

          statusBox.createDiv({
            cls: "early-exclude-test-result",
            text: "Rules use .gitignore semantics (last match wins; excluded parent directories are never entered or watched). Rule changes apply after reloading the vault.",
          });
        },
      },
      {
        name: "Read .gitignore",
        desc: `Automatically exclude paths matched by the vault root .gitignore (${configDir} is always protected).`,
        control: {
          type: "toggle",
          key: "useGitignore",
          defaultValue: DEFAULT_SETTINGS.useGitignore,
        },
      },
      {
        name: "Read .obsidianignore",
        desc: "Read additional device-local gitignore patterns from .obsidianignore at the vault root.",
        control: {
          type: "toggle",
          key: "useObsidianIgnore",
          defaultValue: DEFAULT_SETTINGS.useObsidianIgnore,
        },
      },
      {
        name: "Scope macOS file watchers",
        desc: "Replace the recursive root watcher with a non-recursive root watcher plus recursive watches only on non-ignored top-level folders.",
        control: {
          type: "toggle",
          key: "scopeMacOsWatchers",
          defaultValue: DEFAULT_SETTINGS.scopeMacOsWatchers,
        },
      },
      {
        name: "Inline patterns",
        desc: "Extra gitignore-style patterns (one per line), applied after .gitignore and .obsidianignore.",
        control: {
          type: "textarea",
          key: "patterns",
          placeholder: "node_modules/\ndist/\nbuild/\n*.tmp",
          rows: 6,
          defaultValue: DEFAULT_SETTINGS.patterns,
        },
      },
      {
        name: "Debug logging",
        desc: "Log skipped directories, files, and dropped watcher events to the developer console.",
        control: {
          type: "toggle",
          key: "debugLog",
          defaultValue: DEFAULT_SETTINGS.debugLog,
        },
      },
      {
        id: "test-path",
        name: "Test active path",
        desc: "Check how the currently loaded rules classify a vault-relative path.",
        render: (setting) => {
          const resultEl = setting.descEl.createDiv({ cls: "early-exclude-test-result" });
          setting.addText((text) => {
            text.setPlaceholder("node_modules/pkg/README.md");
            text.onChange((value) => {
              const explanation = this.plugin.matcher.explain(value);
              resultEl.setText(`${explanation.verdict.toUpperCase()} — ${explanation.detail}`);
            });
          });
        },
      },
      {
        id: "reload-vault",
        name: "Reload vault",
        desc: "Re-run plugin initialization and vault scan with your saved settings.",
        render: (setting) => {
          setting.addButton((button) =>
            button
              .setButtonText("Reload now")
              .setCta()
              .onClick(() => {
                window.location.reload();
              })
          );
        },
      },
    ];
  }
}
