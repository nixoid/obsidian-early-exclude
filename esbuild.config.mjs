import esbuild from "esbuild";

const isTestLib = process.argv.includes("--test-lib");

if (isTestLib) {
  await esbuild.build({
    entryPoints: ["src/paths.ts", "src/matcher.ts", "src/adapter-patch.ts", "src/metadata-patch.ts"],
    outdir: "dist-test",
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    sourcemap: false,
    external: ["obsidian"],
    outExtension: { ".js": ".mjs" },
  });
} else {
  await esbuild.build({
    entryPoints: ["src/main.ts"],
    outfile: "main.js",
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "es2022",
    sourcemap: false,
    treeShaking: true,
    external: [
      "obsidian",
      "electron",
      "@codemirror/autocomplete",
      "@codemirror/collab",
      "@codemirror/commands",
      "@codemirror/language",
      "@codemirror/lint",
      "@codemirror/search",
      "@codemirror/state",
      "@codemirror/view",
      "@lezer/common",
      "@lezer/highlight",
      "@lezer/lr",
    ],
  });
}
