# Early Exclude (Obsidian Plugin)

Desktop Obsidian plugin that excludes `.gitignore`, `.obsidianignore`, and inline gitignore-style paths from **scanning, indexing, and OS-level file watching** — before `vault.load()` runs.

## Why

Obsidian's built-in **Excluded files** (`userIgnoreFilters`) only dims or filters views (Search, Graph, Quick Switcher, Properties). Underneath, `NodeFSAdapter` still traverses, `lstat`s, watches, and reconciles every excluded folder on disk — which can freeze Obsidian for minutes on vaults containing large data directories, `node_modules`, build artifacts, or nested Git repositories.

In Obsidian desktop, `app.plugins.initialize()` is awaited **before** `app.vault.load()` calls `adapter.watch()` → `startWatchPath("/")` → `listAll()`. Patching `FileSystemAdapter` and `MetadataCache` inside plugin `onload()` intercepts scanning, watching, and stale-cache cleanup from the very first entry without modifying `Obsidian.app` or `obsidian-*.asar`.

## Features

- **Real `.gitignore` semantics:** Reads `.gitignore`, optional `.obsidianignore`, and inline patterns in Settings (last match wins; excluded parent directories are never entered or watched; `!` negation works inside non-excluded directories such as `logs/*` + `!logs/keep.md`).
- **Always protects `.obsidian`:** Vault root and `vault.configDir` (including custom or nested config directories) are never ignored, even when `.obsidian/` is in `.gitignore`.
- **macOS OS-level watcher scoping:** Replaces the single recursive `fs.watch(vaultRoot, { recursive: true })` with a non-recursive root watcher plus recursive watchers only on non-ignored, non-dot top-level directories (and `vault.configDir`). Newly created allowed top-level folders attach automatically. On Linux, skips creating `inotify` watches for ignored folders.
- **Zero queued watcher churn:** Drops matching events in `onFileChange` before `setTimeout`, `queue()`, `readdir()`, `lstat()`, or `trigger("raw")`.
- **Symlink-safe:** Blocks ignored symlinks as well as symlinks resolving to ignored targets inside the vault.
- **Stale IndexedDB `O(N²)` freeze guard:** Suspends per-file `updateRelatedLinks()` during `metadataCache.initialize()` and performs a single bulk `metadataCache.clear()` when ≥ 200 stale now-ignored entries remain in IndexedDB from a previous run.
- **Fail-loud compatibility check:** Validates private `NodeFSAdapter` method signatures before patching and shows a notice if a future Obsidian release changes them.

## Installation

### Via BRAT
1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin in Obsidian.
2. Add beta plugin: `https://github.com/nixoid/obsidian-early-exclude`.
3. Enable **Early Exclude** and reload/reopen the vault.

### Manual
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/nixoid/obsidian-early-exclude/releases).
2. Copy them into `<vault>/.obsidian/plugins/early-exclude/`.
3. Enable **Early Exclude** under **Settings → Community plugins** (or add `"early-exclude"` to `.obsidian/community-plugins.json`) and reload/reopen the vault.

## Configuration

Open **Settings → Early Exclude** to configure:
- **Read `.gitignore`** (default: on)
- **Read `.obsidianignore`** (default: on)
- **Scope macOS OS watchers** (default: on)
- **Inline patterns** (gitignore syntax, applied after `.gitignore` and `.obsidianignore`)
- **Test active path** — live path verdict debugger
- **Reload now** — rule changes apply on reload/reopen

## Update Survival & Tradeoffs

- **Survives Obsidian auto-updates** (no ASAR patching; preserves macOS code signing).
- **Desktop only:** Requires Electron's `FileSystemAdapter` (`NodeFSAdapter`).
- **Private adapter hooks:** Relies on Obsidian's internal `NodeFSAdapter` and `MetadataCache` methods; checks capabilities on startup and disables safely with a notice if an update alters them.
- **Requires Community Plugins enabled** before opening a huge vault; if enabled after `layoutReady`, reload or reopen the vault once so exclusions run before `vault.load()`.

## Development

```bash
npm install
npm run lint    # eslint with eslint-plugin-obsidianmd
npm run build   # tsc --noEmit + esbuild bundle -> main.js
npm test        # unit tests (incl. git check-ignore parity), mock NodeFSAdapter + live fs.watch, and MetadataCache tests
```

## License

MIT — see [LICENSE](./LICENSE).
