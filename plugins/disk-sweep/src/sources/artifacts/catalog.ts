/**
 * Known folders of package managers and apps, relative to the home folder, with what they are for.
 * Only sizes are read. Report only: Disk Sweep never offers to delete them.
 */
export type CatalogGroup = "package-cache" | "app-cache";
export type CatalogEntry = { key: string; group: CatalogGroup; label: string; purpose: string; paths: readonly string[] };

const support = "Library/Application Support";
const under = (root: string, ...names: string[]) => names.map(name => `${root}/${name}`);
const chromium = ["Cache", "Code Cache", "GPUCache", "Service Worker/CacheStorage"];
const vscode = [...chromium, "CachedData", "CachedExtensionVSIXs"];

export const catalog: readonly CatalogEntry[] = [
  { key: "go-modules", group: "package-cache", label: "Go modules", purpose: "Downloaded Go dependencies, shared by every Go project. Builds download them again.", paths: ["go/pkg/mod"] },
  { key: "go-build", group: "package-cache", label: "Go build cache", purpose: "Compiled Go packages. The next build recreates them.", paths: ["Library/Caches/go-build", ".cache/go-build"] },
  { key: "npm", group: "package-cache", label: "npm package cache", purpose: "Downloaded npm packages.", paths: [".npm/_cacache"] },
  { key: "npx", group: "package-cache", label: "npx tools", purpose: "Packages npx installed to run them. Running servers and tools may still use them.", paths: [".npm/_npx"] },
  { key: "pnpm-store", group: "package-cache", label: "pnpm store", purpose: "Packages that projects link into node_modules.", paths: ["Library/pnpm/store", ".local/share/pnpm/store"] },
  { key: "pnpm-metadata", group: "package-cache", label: "pnpm metadata cache", purpose: "Package metadata and dlx installs.", paths: ["Library/Caches/pnpm", ".cache/pnpm"] },
  { key: "yarn", group: "package-cache", label: "Yarn cache (Berry and Classic)", purpose: "Downloaded Yarn packages.", paths: [".yarn/berry/cache", "Library/Caches/Yarn", ".cache/yarn"] },
  { key: "bun", group: "package-cache", label: "Bun package cache", purpose: "Downloaded Bun packages.", paths: [".bun/install/cache"] },
  { key: "uv", group: "package-cache", label: "uv cache", purpose: "Python packages and built wheels.", paths: [".cache/uv"] },
  { key: "pip", group: "package-cache", label: "pip cache", purpose: "Downloaded Python packages.", paths: ["Library/Caches/pip", ".cache/pip"] },
  { key: "virtualenv", group: "package-cache", label: "virtualenv wheels", purpose: "Seed packages for new Python environments.", paths: [`${support}/virtualenv`, ".local/share/virtualenv", ".cache/virtualenv"] },
  { key: "pre-commit", group: "package-cache", label: "pre-commit environments", purpose: "Hook tools for pre-commit and prek, installed again on the next run.", paths: [".cache/pre-commit", ".cache/prek"] },
  { key: "pycache", group: "package-cache", label: "Shared Python bytecode", purpose: "Compiled Python files, recreated on import.", paths: [".cache/pycache"] },
  { key: "puccinialin", group: "package-cache", label: "puccinialin Rust toolchains", purpose: "Rust that Python package builds downloaded for themselves.", paths: ["Library/Caches/puccinialin", ".cache/puccinialin"] },
  { key: "cargo", group: "package-cache", label: "Cargo registry", purpose: "Downloaded Rust crates.", paths: [".cargo/registry"] },
  { key: "homebrew", group: "package-cache", label: "Homebrew downloads", purpose: "Installers and bottles. brew cleanup removes the old ones.", paths: ["Library/Caches/Homebrew/downloads", ".cache/Homebrew/downloads"] },
  { key: "duckdb", group: "package-cache", label: "DuckDB extensions", purpose: "Extensions for each DuckDB version, installed again when needed.", paths: [".duckdb/extensions"] },
  { key: "huggingface", group: "package-cache", label: "Hugging Face models", purpose: "Downloaded models and datasets. They can be large to download again.", paths: [".cache/huggingface"] },
  { key: "playwright", group: "package-cache", label: "Playwright browsers", purpose: "Browsers for tests and agents. Each project needs its own Playwright version's browser.", paths: ["Library/Caches/ms-playwright", "Library/Caches/ms-playwright-mcp", ".cache/ms-playwright"] },
  { key: "xcode-derived", group: "package-cache", label: "Xcode DerivedData", purpose: "Xcode build output and indexes, rebuilt on the next build.", paths: ["Library/Developer/Xcode/DerivedData"] },
  { key: "xcode-previews", group: "package-cache", label: "Xcode preview simulators", purpose: "Simulators for SwiftUI previews, created again when needed.", paths: ["Library/Developer/Xcode/UserData/Previews/Simulator Devices"] },
  { key: "simulators", group: "package-cache", label: "Simulators", purpose: "Simulator devices with their installed apps and data.", paths: ["Library/Developer/CoreSimulator/Devices"] },

  { key: "vscode", group: "app-cache", label: "VS Code caches", purpose: "Editor web and code caches. Settings and edit history are elsewhere.", paths: [...under(`${support}/Code`, ...vscode), ...under(".config/Code", ...vscode)] },
  { key: "vscode-extensions", group: "app-cache", label: "VS Code extensions", purpose: "Installed extensions, shared by every profile. Not a cache.", paths: [".vscode/extensions", ".vscode-server/extensions"] },
  { key: "chrome", group: "app-cache", label: "Chrome cache", purpose: "Web pages and scripts. Profiles and history are elsewhere.", paths: ["Library/Caches/Google/Chrome", ".cache/google-chrome"] },
  { key: "bb-browser", group: "app-cache", label: "bb browser cache", purpose: "Web cache of bb's built-in browser. Sign-ins are elsewhere.", paths: under(`${support}/bb/Partitions/bb-browser`, ...chromium) },
  { key: "spotify", group: "app-cache", label: "Spotify cache", purpose: "Streamed music. It may include downloads for offline use.", paths: [`${support}/Spotify/PersistentCache/Storage`, "Library/Caches/com.spotify.client", ".cache/spotify"] },
  { key: "notion", group: "app-cache", label: "Notion cache", purpose: "Web and offline content. Let Notion finish syncing before clearing it in the app.", paths: under(`${support}/Notion/Partitions/notion`, ...chromium) },
  { key: "todoist", group: "app-cache", label: "Todoist cache", purpose: "Web cache of the Todoist app.", paths: under(`${support}/Todoist`, ...chromium) },
  { key: "jetbrains", group: "app-cache", label: "JetBrains caches", purpose: "IDE indexes, rebuilt when a project opens.", paths: ["Library/Caches/JetBrains", ".cache/JetBrains"] },
  { key: "updaters", group: "app-cache", label: "App updater downloads", purpose: "Update packages apps and Google Updater downloaded.", paths: [`${support}/Caches`, `${support}/Google/GoogleUpdater/crx_cache`] },
];
