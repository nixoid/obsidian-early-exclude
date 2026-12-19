import {
  App,
  FileSystemAdapter,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
} from "obsidian";
import { installEarlyExclude, type PatchHandle, type RuntimeStats } from "./adapter-patch.ts";
import { installMetadataCachePatch, type MetadataPatchHandle } from "./metadata-patch.ts";
import { IgnoreMatcher, type IgnoreSource } from "./matcher.ts";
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
    if (adapter.fsPromises && typeof adapter.fsPromises.readFile === "function" && typeof adapter.getFullRealPath === "function") {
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
  public matcher: IgnoreMatcher = new IgnoreMatcher([], ".obsidian");
  public patchHandle: PatchHandle | null = null;
  public metadataPatchHandle: MetadataPatchHandle | null = null;
  public lateLoad = false;

  public override async onload(): Promise<void> {
    this.settings = normalizeSettings(await this.loadData());
    this.addSettingTab(new EarlyExcludeSettingTab(this.app, this));

    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) {
      new Notice("Early Exclude: desktop FileSystemAdapter is required.");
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
        "Early Exclude enabled. Reload or reopen the vault so exclusions run before indexing and watching.",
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
        `Early Exclude inactive (${stats.status}): ${stats.errorMessage ?? "unknown error"}`,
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

  public override display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Early Exclude" });

    const stats = this.plugin.getRuntimeStats();
    const statusBox = containerEl.createDiv({ cls: "setting-item-description" });
    statusBox.style.marginBottom = "1em";
    statusBox.style.padding = "0.75em";
    statusBox.style.borderRadius = "6px";
    statusBox.style.background = "var(--background-secondary)";

    if (this.plugin.lateLoad) {
      statusBox.createEl("div", {
        text: "Status: Waiting for vault reload (enabled after initial vault scan).",
      });
    } else if (!stats) {
      statusBox.createEl("div", { text: "Status: Inactive (desktop adapter unavailable)." });
    } else if (stats.status !== "active") {
      statusBox.createEl("div", {
        text: `Status: ${stats.status} — ${stats.errorMessage ?? ""}`,
      });
    } else {
      statusBox.createEl("div", {
        text: `Status: Active | Sources: ${
          this.plugin.matcher.loadedSources.length > 0
            ? this.plugin.matcher.loadedSources.join(", ")
            : "none"
        }`,
      });
      statusBox.createEl("div", {
        text: `Skipped dirs: ${stats.skippedDirs} | Skipped pre-stat: ${stats.skippedEntriesBeforeStat} | Skipped files: ${stats.skippedFiles} | Dropped watch events: ${stats.droppedWatchEvents}`,
      });
      if (stats.scopedMacOsWatchActive) {
        statusBox.createEl("div", {
          text: `macOS watchers: ${stats.watchedTopLevelDirs.join(", ") || "(none)"} | Unwatched: ${stats.unwatchedTopLevelDirs.join(", ") || "(none)"}`,
        });
      }
    }

    containerEl.createEl("p", {
      text: "Rules use real .gitignore semantics (last match wins; excluded parent directories are never entered or watched). Rule changes take effect after reloading the vault.",
      cls: "setting-item-description",
    });

    new Setting(containerEl)
      .setName("Read .gitignore")
      .setDesc("Automatically exclude paths matched by the vault root .gitignore (.obsidian is always protected).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.useGitignore).onChange(async (value) => {
          this.plugin.settings.useGitignore = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Read .obsidianignore")
      .setDesc("Read additional device-local gitignore patterns from .obsidianignore at the vault root.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.useObsidianIgnore).onChange(async (value) => {
          this.plugin.settings.useObsidianIgnore = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Scope macOS OS watchers")
      .setDesc("Replace the recursive root watcher with a non-recursive root watcher plus recursive watches only on non-ignored top-level folders.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.scopeMacOsWatchers).onChange(async (value) => {
          this.plugin.settings.scopeMacOsWatchers = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Inline patterns")
      .setDesc("Extra gitignore-style patterns (one per line), applied after .gitignore and .obsidianignore.")
      .addTextArea((area) => {
        area.setPlaceholder("node_modules/\ndist/\nbuild/\n*.tmp");
        area.setValue(this.plugin.settings.patterns);
        area.inputEl.rows = 6;
        area.inputEl.style.width = "100%";
        area.onChange(async (value) => {
          this.plugin.settings.patterns = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Debug logging")
      .setDesc("Log skipped directories, files, and dropped watcher events to the developer console.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.debugLog).onChange(async (value) => {
          this.plugin.settings.debugLog = value;
          await this.plugin.saveSettings();
        })
      );

    let resultEl: HTMLElement | null = null;
    new Setting(containerEl)
      .setName("Test active path")
      .setDesc("Check how the currently loaded rules classify a vault-relative path.")
      .addText((text) => {
        text.setPlaceholder("node_modules/pkg/README.md");
        text.onChange((value) => {
          if (!resultEl) return;
          const explanation = this.plugin.matcher.explain(value);
          resultEl.setText(`${explanation.verdict.toUpperCase()} — ${explanation.detail}`);
        });
      });
    resultEl = containerEl.createDiv({ cls: "setting-item-description" });
    resultEl.style.marginTop = "-0.5em";
    resultEl.style.marginBottom = "1em";

    new Setting(containerEl)
      .setName("Reload vault")
      .setDesc("Re-run plugin initialization and vault scan with your saved settings.")
      .addButton((button) =>
        button
          .setButtonText("Reload now")
          .setCta()
          .onClick(() => {
            window.location.reload();
          })
      );
  }
}
