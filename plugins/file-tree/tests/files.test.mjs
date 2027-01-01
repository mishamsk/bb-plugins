import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";

const { window } = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
after(() => window.close());
for (const key of [
  "window", "document", "Element", "HTMLElement", "HTMLDivElement", "HTMLStyleElement",
  "HTMLTemplateElement", "HTMLButtonElement", "HTMLInputElement", "ShadowRoot", "SVGElement",
  "customElements", "FormData", "Node", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) globalThis[key] = window[key];
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.CSSStyleSheet = class { replaceSync() {} };
// Tall enough that the virtualized tree renders every row.
Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { value: 50_000 });
window.HTMLElement.prototype.scrollIntoView = () => {};
// tsx uses the classic JSX runtime for the linked package in node_modules.
globalThis.React = await import("react");

const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { fireEvent, waitFor } = await import("@testing-library/react");
const app = await loadPluginApp(() => import("../app.tsx"));
const tab = app.tabs.find(tab => tab.title === "Files");
const [viewer] = app.fileOpeners;
const storage = "Thread storage · outside workspace";

// Like bb: a depth-first walk that stops at the limit, skips excluded names and
// fails on an unreadable folder. Folders are nested objects, files are true.
function listPaths(tree, { excludeNames = [], limit: max, query }) {
  let paths = [];
  const limit = query ? Infinity : max;
  function walk(folder, prefix) {
    if (folder === "unreadable") throw new Error("EACCES");
    for (const [name, child] of Object.entries(folder)) {
      if (paths.length > limit) return;
      const path = prefix + name;
      if (excludeNames.includes(name) || excludeNames.includes(path)) continue;
      paths.push({ kind: child === true ? "file" : "directory", name, path });
      if (child !== true) walk(child, path + "/");
    }
  }
  walk(tree, "");
  if (query) paths = paths.filter(row => row.kind === "file" && row.path.includes(query));
  return { paths: paths.slice(0, max), truncated: paths.length > max };
}

function openFiles(t, sdk) {
  const slot = renderSlot(tab, { threadId: "thread-one", environment: { id: "env-one" } }, { sdk, openFilePreview: () => true });
  t.after(() => slot.lifecycle.unmount());
  const buttons = () => [...slot.container.querySelector("file-tree-container")?.shadowRoot.querySelectorAll("button") ?? []];
  const findRow = predicate => waitFor(() => {
    const item = buttons().find(predicate);
    assert.ok(item);
    return item;
  });
  return {
    slot, buttons, findRow,
    expand: async name => fireEvent.click(await findRow(item =>
      item.getAttribute("aria-expanded") === "false" && item.textContent === name)),
    request: method => slot.inspection.sdkCalls.findLast(call => call.method === method).args[0],
    refresh: async () => {
      const button = slot.getByRole("button", { name: "Refresh files" });
      await waitFor(() => assert.equal(button.disabled, false));
      fireEvent.click(button);
    },
  };
}

test("Files browses, searches and previews exact targets across roots", async t => {
  assert.equal(tab.context.kind, "thread");
  const name = 'guide #1%"雪.md';
  const path = "docs/" + name;
  const row = (folderPath = null) => ({ kind: "file", path, folderPath });
  const extras = ["/north/shared", "/south/shared", "/extra/Workspace", "/extra/" + storage];
  let files = [row(), ...extras.map(row), row("/north/shared"), row("relative"), { ...row(), path: "../outside" }];
  let stored = [row(), { ...row(), path: "/outside" }];
  const { slot, findRow, expand, request, refresh } = openFiles(t, {
    environments: {
      paths: async ({ folders }) => ({ paths: folders === "main" ? files.filter(row => !row.folderPath) : files, truncated: false }),
      get: async ({ environmentId }) => ({ id: environmentId, hostId: "machine-one", path: "/work/project" }),
      experimental_repos: async () => ({ repos: [], truncated: false }),
    },
    files: { listPaths: async args => listPaths({ docs: { [name]: true } }[args.path.split("/").at(-1)]
      ?? { docs: { [name]: true } }, args) },
    threads: {
      storageLocation: async () => ({ hostId: "machine-two", storageRootPath: "/stored/thread-one" }),
      storagePaths: async () => {
        if (!stored) throw new Error("unavailable");
        return { paths: stored, truncated: false };
      },
    },
  });
  const file = root => findRow(item => item.dataset.bbFile === root + "/" + path);
  const previews = () => slot.inspection.navigateCalls.map(call => {
    assert.equal(call.method, "experimental_openFilePreview");
    assert.equal(call.options.location, null);
    assert.equal(call.options.opener, viewer.id);
    return call.options.target;
  });

  for (const root of ["Workspace", storage, "shared ‹ north", "shared ‹ south", "Workspace ‹ extra", storage + " ‹ extra"]) {
    await expand(root);
    await expand("docs");
    fireEvent.click(await file(root));
    const folder = { Workspace: "/work/project", [storage]: "/stored/thread-one" }[root];
    if (folder) assert.equal(request("files.listPaths").path, folder + "/docs");
  }
  assert.equal(request("environments.get").environmentId, "env-one");
  assert.equal(request("threads.storageLocation").threadId, "thread-one");
  assert.deepEqual(previews(), [
    { kind: "workspace", environmentId: "env-one", path },
    { kind: "thread-storage", threadId: "thread-one", path },
    ...extras.map(root => ({ kind: "host", hostId: "machine-one", path: root + "/" + path })),
  ]);

  files = [row("/south/shared")];
  const search = slot.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "guide" } });
  await slot.findByText(/^2 files\./);
  assert.equal(request("environments.paths").query, "guide");
  assert.equal(request("threads.storagePaths").query, "guide");
  fireEvent.click(await file("shared ‹ south"));
  assert.equal(previews().at(-1).path, "/south/shared/" + path);
  fireEvent.click(await file(storage));
  files = [row()];
  await refresh();
  await file("Workspace");
  assert.equal((await file(storage)).getAttribute("aria-selected"), "true");
  assert.equal((await file("Workspace")).getAttribute("aria-selected"), "false");

  stored = null;
  await refresh();
  await slot.findByText("Could not search thread storage.");
  fireEvent.click(await file("Workspace"));
  assert.deepEqual(previews().at(-1), previews()[0]);
  stored = [];
  files = [];
  await refresh();
  await slot.findByText(/^No matching files\./);
  assert.equal(slot.queryByRole("alert"), null);

  const before = slot.inspection.sdkCalls.length;
  slot.lifecycle.rerender(React.createElement(tab.component, { threadId: "thread-two", environment: null }));
  await slot.findByText(/this thread has no environment/);
  assert.equal(slot.queryByRole("searchbox"), null);
  assert.equal(slot.inspection.sdkCalls.length, before);
});

test("Files shows every top-level folder and counts the entries it hides", async t => {
  const many = (count, prefix) => Object.fromEntries(Array.from({ length: count }, (_, i) => [prefix + i, true]));
  const project = {
    archive: many(10_001, "scan-"), photos: many(450, "photo-"), node_modules: { pkg: many(3, "file-") },
    ".config": { "app.json": true }, "notes.md": true, "debug.log": true, ".env": true,
  };
  let listing = { paths: ["archive", "photos", ".config", "notes.md"].map(path => ({ kind: "file", path, folderPath: null })), truncated: false };
  const { slot, buttons, findRow, expand, request, refresh } = openFiles(t, {
    environments: {
      paths: async ({ folders, query }) => query ? { paths: [
        { kind: "file", path: "notes.md", folderPath: null }, { kind: "file", path: ".config/app.json", folderPath: null },
      ], truncated: true } : folders === "main" ? listing : { paths: [], truncated: false },
      get: async () => ({ id: "env-one", hostId: "machine-one", path: "/work/project" }),
      experimental_repos: async () => ({ repos: [{ source: "main", label: "", path: "/work/project", rootPath: "/work/project" }], truncated: false }),
    },
    files: { listPaths: async args => listPaths(args.path === "/work/project" ? project : project[args.path.split("/").at(-1)], args) },
    hosts: { directory: async () => ({ entries: Object.entries(project).filter(([name]) => !/^\.|^node_modules$/.test(name))
      .map(([name, child]) => ({ name, kind: child === true ? "file" : "directory" })) }) },
    threads: {
      storageLocation: async () => ({ hostId: "machine-one", storageRootPath: "/stored/thread-one" }),
      storagePaths: async () => ({ paths: [], truncated: false }),
    },
  });
  const note = text => findRow(item => item.textContent.includes(text));
  const names = () => buttons().filter(item => item.getAttribute("aria-level") === "2")
    .map(item => item.textContent.replace(/[\ufeff\u200e]/g, ""));
  const ignored = slot.getByLabelText("Show ignored");
  const dots = slot.getByLabelText("Show dot files");

  // The first folder alone exceeds bb's limit, so the tab lists again without it.
  await expand("Workspace");
  await note("… 3 more hidden (ignored)");
  assert.deepEqual(names(), [".config", "archive", "photos", "notes.md", "… 3 more hidden (ignored)"]);
  const calls = slot.inspection.sdkCalls.filter(call => call.method === "files.listPaths");
  assert.deepEqual(calls.map(call => call.args[0].excludeNames), [[], ["archive"]]);

  fireEvent.click(dots);
  await note("… 4 more hidden (1 dot entry, 3 ignored)");
  assert.ok(!names().includes(".config"));
  fireEvent.click(ignored);
  await note("… 2 more hidden (dot entries)");
  fireEvent.click(dots);
  await waitFor(() => assert.deepEqual(names(),
    [".config", "archive", "node_modules", "photos", ".env", "debug.log", "notes.md"]));

  await expand("photos");
  for (const hidden of [250, 50]) {
    await note(`… ${hidden} more hidden (not loaded yet)`);
    fireEvent.click(await note("Load more"));
  }
  await waitFor(() => assert.ok(!buttons().some(item => /Load more|more hidden/.test(item.textContent))));
  await expand("archive");
  await note("… at least 9,800 more hidden (not loaded yet, bb's 10,000-entry limit)");

  const search = slot.getByRole("searchbox");
  fireEvent.click(ignored);
  fireEvent.click(dots);
  fireEvent.change(search, { target: { value: "o" } });
  await slot.findByText(/^1 file\. Partial results: .* 1 more in dot files and folders\. Ignored files were not searched\.$/);
  fireEvent.click(ignored);
  await waitFor(() => assert.equal(request("files.listPaths").query, "o"));
  assert.deepEqual(request("files.listPaths").excludeNames, []);
  fireEvent.click(ignored);
  fireEvent.click(dots);
  fireEvent.change(search, { target: { value: "" } });

  // A capped list cannot say what Git ignores. An unreadable folder must not hide the rest.
  listing = { paths: [{ kind: "file", path: "notes.md", folderPath: null }], truncated: true };
  project.locked = "unreadable";
  await refresh();
  await note("… 7 more hidden (not checked for ignore rules)");
  await slot.findByText(/could not check every entry against Git's ignore rules/);

  // Leaving a search shows the opened file beyond the first page, and new files.
  fireEvent.click(ignored);
  fireEvent.change(search, { target: { value: "photo-449" } });
  await slot.findByText(/Nothing named locked was searched\./);
  fireEvent.click(await note("photo-449"));
  project["new.txt"] = true;
  fireEvent.change(search, { target: { value: "" } });
  await note("new.txt");
  assert.equal((await note("photo-449")).getAttribute("aria-selected"), "true");
});

test("The viewer toggles line numbers and exports a saved note", async t => {
  assert.deepEqual(viewer.extensions, []);
  const metadata = {};
  const scope = { kind: "thread", threadId: "thread-one", environmentId: "env-one", projectId: "project-one" };
  const Original = () => "bb preview";
  const props = (path, kind, range = null) => ({
    path, source: { kind, threadId: "thread-one", environmentId: "env-one", projectId: null },
    experimental_lineRange: range, Original,
  });
  const openViewer = (...file) => {
    const slot = renderSlot(viewer, props(...file), { composer: { scope }, sdk: {
      environments: { get: async () => ({ projectId: "project-one", hostId: "machine-two" }) },
      files: { read: async () => ({ content: "one\ntwo\n", contentEncoding: "utf8" }) },
      projects: { fileContent: async () => ({ content: "# Guide\n", contentEncoding: "utf8" }) },
      threads: {
        getPluginMetadata: async () => metadata,
        updatePluginMetadata: async ({ set }) => Object.assign(metadata, set),
      },
    } });
    t.after(() => slot.lifecycle.unmount());
    return slot;
  };

  const slot = openViewer("/extra/shared/main.ts", "host", { startLineNumber: 2, endLineNumber: 2 });
  const numbers = await slot.findByLabelText("Line numbers");
  const code = () => slot.container.querySelector("diffs-container").shadowRoot.querySelector("pre");
  await waitFor(() => assert.ok(code()));
  assert.equal(numbers.checked, true);
  assert.equal(code().hasAttribute("data-disable-line-numbers"), false);
  fireEvent.click(numbers);
  await waitFor(() => assert.equal(code().hasAttribute("data-disable-line-numbers"), true));
  const { hostId, path } = slot.inspection.sdkCalls.find(call => call.method === "files.read").args[0];
  assert.deepEqual([hostId, path], ["machine-two", "/extra/shared/main.ts"]);

  fireEvent.click(slot.getByText("Comment on selection"));
  fireEvent.change(await slot.findByLabelText("Comment on /extra/shared/main.ts:2 ( )"), { target: { value: "Rename this" } });
  await slot.findByText("1 note · Saved", { exact: false });
  assert.match(JSON.stringify(metadata), /Rename this/);
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  assert.match(slot.inspection.experimental_clipboardWrites[0].text, /## \/extra\/shared\/main\.ts:2 \( \)\n\*\*#1\*\* Rename this/);

  const guide = openViewer("docs/guide.md", "workspace");
  assert.ok(guide.getByText("bb preview"));
  fireEvent.click(guide.getByText("Source"));
  await guide.findByText("Comment on file");
  assert.equal(guide.queryByText("bb preview"), null);

  // bb can reuse an open viewer for another file, which starts in its own view.
  const show = path => guide.lifecycle.rerender(React.createElement(viewer.component, props(path, "workspace")));
  show("docs/other.md");
  assert.ok(guide.getByText("bb preview"));
  show("src/main.ts");
  await guide.findByLabelText("Line numbers");
  assert.equal(guide.queryByText("bb preview"), null);
});
