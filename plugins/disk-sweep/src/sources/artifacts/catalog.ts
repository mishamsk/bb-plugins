/**
 * Known folders of package managers and apps, relative to the home folder, with what they are for.
 * Only sizes are read. Report only here: npm, pnpm, uv, Go and pip caches become rows of the caches
 * source, with the tool's own command, whenever that tool can clean them.
 */
export type CatalogGroup = "package-cache" | "app-cache";
export type CatalogEntry = { key: string; group: CatalogGroup; label: string; purpose: string; paths: readonly string[]; /** Why no action is offered. */ why?: string };

const support = "Library/Application Support";
const under = (root: string, ...names: string[]) => names.map(name => `${root}/${name}`);
const chromium = ["Cache", "Code Cache", "GPUCache", "Service Worker/CacheStorage"];
const vscode = [...chromium, "CachedData", "CachedExtensionVSIXs"];

export const catalog: readonly CatalogEntry[] = [
  { key: "go-modules", group: "package-cache", label: "Go modules", purpose: "Downloaded Go dependencies, shared by every Go project. Builds download them again.", paths: ["go/pkg/mod"] },
  { key: "go-build", group: "package-cache", label: "Go build cache", purpose: "Compiled Go packages. The next build recreates them.", paths: ["Library/Caches/go-build", ".cache/go-build"] },
  { key: "npm", group: "package-cache", label: "npm package cache", purpose: "Downloaded npm packages.", paths: [".npm/_cacache"] },
  { key: "npx", group: "package-cache", label: "npx tools", purpose: "Packages npx installed to run them. Running servers and tools may still use them.", paths: [".npm/_npx"], why: "running servers and tools may still use these packages" },
  { key: "pnpm-store", group: "package-cache", label: "pnpm store", purpose: "Packages that projects link into node_modules.", paths: ["Library/pnpm/store", ".local/share/pnpm/store"] },
  { key: "pnpm-metadata", group: "package-cache", label: "pnpm metadata cache", purpose: "Package metadata and dlx installs.", paths: ["Library/Caches/pnpm", ".cache/pnpm"], why: "pnpm clears this only package by package" },
  { key: "yarn", group: "package-cache", label: "Yarn cache (Berry and Classic)", purpose: "Downloaded Yarn packages.", paths: [".yarn/berry/cache", "Library/Caches/Yarn", ".cache/yarn"], why: "the clean command depends on each project's Yarn version" },
  { key: "bun", group: "package-cache", label: "Bun package cache", purpose: "Downloaded Bun packages.", paths: [".bun/install/cache"], why: "Bun's clean command can also remove bunx tools that are running" },
  { key: "uv", group: "package-cache", label: "uv cache", purpose: "Python packages and built wheels.", paths: [".cache/uv"] },
  { key: "pip", group: "package-cache", label: "pip cache", purpose: "Downloaded Python packages.", paths: ["Library/Caches/pip", ".cache/pip"] },
  { key: "virtualenv", group: "package-cache", label: "virtualenv wheels", purpose: "Seed packages for new Python environments.", paths: [`${support}/virtualenv`, ".local/share/virtualenv", ".cache/virtualenv"], why: "it has no clean command" },
  { key: "pre-commit", group: "package-cache", label: "pre-commit environments", purpose: "Hook tools for pre-commit and prek, installed again on the next run.", paths: [".cache/pre-commit", ".cache/prek"], why: "these tools change their cache even to report it. Run prek cache gc or pre-commit gc yourself" },
  { key: "pycache", group: "package-cache", label: "Shared Python bytecode", purpose: "Compiled Python files, recreated on import.", paths: [".cache/pycache"], why: "it has no clean command" },
  { key: "puccinialin", group: "package-cache", label: "puccinialin Rust toolchains", purpose: "Rust that Python package builds downloaded for themselves.", paths: ["Library/Caches/puccinialin", ".cache/puccinialin"], why: "it has no clean command, and a build may be using it" },
  { key: "cargo", group: "package-cache", label: "Cargo registry", purpose: "Downloaded Rust crates.", paths: [".cargo/registry"], why: "Cargo trims this itself and has no clean command for it" },
  { key: "homebrew", group: "package-cache", label: "Homebrew downloads", purpose: "Installers and bottles. brew cleanup removes the old ones.", paths: ["Library/Caches/Homebrew/downloads", ".cache/Homebrew/downloads"], why: "brew cleanup offers nothing to remove" },
  { key: "duckdb", group: "package-cache", label: "DuckDB extensions", purpose: "Extensions for each DuckDB version, installed again when needed.", paths: [".duckdb/extensions"], why: "DuckDB has no clean command" },
  { key: "huggingface", group: "package-cache", label: "Hugging Face models", purpose: "Downloaded models and datasets. They can be large to download again.", paths: [".cache/huggingface"], why: "choose models one by one with hf cache" },
  { key: "playwright", group: "package-cache", label: "Playwright browsers", purpose: "Browsers for tests and agents. Each project needs its own Playwright version's browser.", paths: ["Library/Caches/ms-playwright", "Library/Caches/ms-playwright-mcp", ".cache/ms-playwright"], why: "each project's Playwright removes its own browsers" },
  { key: "xcode-derived", group: "package-cache", label: "Xcode DerivedData", purpose: "Xcode build output and indexes, rebuilt on the next build.", paths: ["Library/Developer/Xcode/DerivedData"], why: "clear it in Xcode's settings" },
  { key: "xcode-previews", group: "package-cache", label: "Xcode preview simulators", purpose: "Simulators for SwiftUI previews, created again when needed.", paths: ["Library/Developer/Xcode/UserData/Previews/Simulator Devices"], why: "manage these in Xcode" },
  { key: "simulators", group: "package-cache", label: "Simulators", purpose: "Simulator devices with their installed apps and data.", paths: ["Library/Developer/CoreSimulator/Devices"], why: "manage these in Xcode" },

  { key: "vscode", group: "app-cache", label: "VS Code caches", purpose: "Editor web and code caches. Settings and edit history are elsewhere.", paths: [...under(`${support}/Code`, ...vscode), ...under(".config/Code", ...vscode)], why: "clear it in the app" },
  { key: "vscode-extensions", group: "app-cache", label: "VS Code extensions", purpose: "Installed extensions, shared by every profile. Not a cache.", paths: [".vscode/extensions", ".vscode-server/extensions"], why: "uninstall extensions in the app" },
  { key: "chrome", group: "app-cache", label: "Chrome cache", purpose: "Web pages and scripts. Profiles and history are elsewhere.", paths: ["Library/Caches/Google/Chrome", ".cache/google-chrome"], why: "clear it in the app" },
  { key: "bb-browser", group: "app-cache", label: "bb browser cache", purpose: "Web cache of bb's built-in browser. Sign-ins are elsewhere.", paths: under(`${support}/bb/Partitions/bb-browser`, ...chromium), why: "clear it in the app" },
  { key: "spotify", group: "app-cache", label: "Spotify cache", purpose: "Streamed music. It may include downloads for offline use.", paths: [`${support}/Spotify/PersistentCache/Storage`, "Library/Caches/com.spotify.client", ".cache/spotify"], why: "clear it in the app" },
  { key: "notion", group: "app-cache", label: "Notion cache", purpose: "Web and offline content. Let Notion finish syncing before clearing it in the app.", paths: under(`${support}/Notion/Partitions/notion`, ...chromium), why: "clear it in the app" },
  { key: "todoist", group: "app-cache", label: "Todoist cache", purpose: "Web cache of the Todoist app.", paths: under(`${support}/Todoist`, ...chromium), why: "clear it in the app" },
  { key: "jetbrains", group: "app-cache", label: "JetBrains caches", purpose: "IDE indexes, rebuilt when a project opens.", paths: ["Library/Caches/JetBrains", ".cache/JetBrains"], why: "clear it in the IDE" },
  { key: "updaters", group: "app-cache", label: "App updater downloads", purpose: "Update packages apps and Google Updater downloaded.", paths: [`${support}/Caches`, `${support}/Google/GoogleUpdater/crx_cache`], why: "the apps manage these downloads" },
];
