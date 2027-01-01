import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { listPaths, many } from "../../packages/file-tree/fake-listing.mjs";
// Initialize the SDK's query cache in Node before the fake DOM installs
// window, so its browser eviction timers don't keep the test process alive.
import "@tanstack/react-query";

const { window } = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
after(() => window.close());
for (const key of [
  "window", "document", "Element", "HTMLElement", "HTMLDivElement", "HTMLStyleElement",
  "HTMLTemplateElement", "HTMLButtonElement", "HTMLInputElement", "ShadowRoot", "SVGElement",
  "customElements", "FormData", "Node", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) globalThis[key] = window[key];
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.CSSStyleSheet = class { replaceSync() {} };
// Tall enough that the virtualized tree renders a few pages of rows.
Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { value: 20_000 });
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
globalThis.React = await import("react");

const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, fireEvent, waitFor, within } = await import("@testing-library/react");
const app = await loadPluginApp(() => import("./app.tsx"));
const { git } = await import("./git.ts");
const scope = { kind: "thread", threadId: "owner", environmentId: "env", projectId: "project" };

const generated = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/;
const instruction = path => `Please review and address my annotations in \`${path}\``;
const storageLocation = () => ({ hostId: "store", storageRootPath: "/store" });
const written = { outcome: "written", sha256: "a".repeat(64), sizeBytes: 123 };
const mockStorage = { mkdir: () => ({ ok: true }), write: () => written };
const writes = slot => slot.inspection.sdkCalls.filter(call => call.method === "files.write").map(call => call.args[0]);

const sibling = "../other/b.ts";
const siblingLabel = "↑/other/b.ts";
function patch(text) {
  return `diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -0,0 +1 @@\n+${text}\n`;
}

function openReview(t, paths, identical = false, labels = ["", "../other"]) {
  const renderer = renderSlot(app.diffRenderers[0], {
    Original: () => null, path: "b.ts", patch: patch("sibling"), view: "split", overflow: "scroll",
  }, { context: { threadId: "focused-elsewhere" }, composer: { scope } });
  const files = paths.map(path => ({
    path, revision: path === sibling ? "sibling-rev" : "main-rev", changeKind: "added", origin: "tracked",
    loadMode: "auto", previousPath: null, additions: 1, deletions: 0, binary: false,
  }));
  const repos = labels.map(label => ({ label, source: label ? "folder" : "main", error: null }));
  const repo = {
    headSha: "fed987",
    files: () => ({ outcome: "available", files, truncated: false, repos, mergeBaseRef: "ace456",
      initialPatches: paths.includes("b.ts") ? [
        { path: "b.ts", patch: patch(identical ? "sibling" : "main"), truncated: false },
      ] : [] }),
  };
  const metadata = {};
  let viewed = [];
  const slot = renderSlot(app.appOverlays[0], {}, {
    composer: { scope, text: "Existing draft" },
    sdk: { files: mockStorage, threads: {
      storageLocation,
      getPluginMetadata: () => metadata,
      updatePluginMetadata: ({ set, remove }) => {
        for (const key of remove ?? []) delete metadata[key];
        return Object.assign(metadata, set);
      },
    } },
    experimental_rpcContract: git.contract,
    rpc: {
      status: () => ({ env: { outcome: "available", workspace: { checkout: { kind: "detached", headSha: repo.headSha }, mergeBase: {
        mergeBaseBranch: "trunk", baseRef: "abc123", commits: [],
      } } } }),
      files: () => repo.files(),
      viewed: () => ({ files: viewed }),
      markViewed: ({ path, revision }) => { viewed = [{ path, revision }]; return { ok: true }; },
      clearViewed: ({ path }) => { viewed = viewed.filter(file => file.path !== path); return { ok: true }; },
      patches: ({ keys }) => Object.fromEntries(keys.map(key => [key, { outcome: "available",
        patch: { path: JSON.parse(key)[3], patch: patch("sibling"), truncated: false },
      }])),
    },
  });
  t.after(() => {
    const close = slot.queryByText("Close");
    if (close) fireEvent.click(close);
    slot.lifecycle.unmount();
    renderer.lifecycle.unmount();
  });
  const reopen = () => fireEvent.click(renderer.getByRole("button", { name: "Annotate changes" }));
  reopen();
  const row = label => slot.container.querySelector("file-tree-container")?.shadowRoot
    .querySelector(`[data-bb-file="${label}"]`);
  return { slot, repo, metadata, viewed: () => viewed, row, reopen };
}

test("cached Changes notes remain editable but cannot export under a new HEAD until files refresh", async t => {
  const { slot, repo } = openReview(t, ["b.ts"], true, [""]);
  fireEvent.click(await slot.findByText("Comment on file"));
  const edit = value => fireEvent.change(slot.getByLabelText("Comment on b.ts (file-level)"), { target: { value } });
  const checkExports = disabled => {
    for (const name of ["Copy to clipboard", "Share as file", "Send to composer"]) {
      assert.equal(slot.getByText(name).disabled, disabled, name);
    }
  };
  edit("Original");
  checkExports(false);
  repo.headSha = "abc456";
  const files = repo.files();
  repo.files = () => { throw new Error("Files unavailable"); };
  await slot.behavior.experimental_invalidateRpc(["status:env", "files:env"], "bb--git");
  await slot.findByText(/Refresh failed/);
  edit("While stale");
  checkExports(true);

  const retry = Promise.withResolvers();
  repo.files = () => retry.promise;
  fireEvent.click(slot.getByText("Retry"));
  await slot.findByText(/Refreshing comparison/);
  checkExports(true);
  await act(async () => retry.resolve(files));
  await waitFor(() => checkExports(false));
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  assert.match(slot.inspection.experimental_clipboardWrites[0].text, /HEAD abc456[\s\S]*While stale/);
});

test("expanded sibling diff opens its own patch and appends hidden notes to the owning draft", async t => {
  const { slot, metadata, viewed, row, reopen } = openReview(t, ["b.ts", sibling]);
  await slot.findByText(sibling);
  assert.equal(slot.getByLabelText("Comparison").value, "all");
  assert.deepEqual(slot.inspection.rpcCalls.filter(call => call.method === "files").map(call => call.input), [{
    environmentId: "env", target: { type: "all", mergeBaseBranch: "trunk" }, ignoreWhitespace: false,
  }]);
  assert.deepEqual(viewed(), []);
  const patchRequest = slot.inspection.rpcCalls.find(call => call.method === "patches");
  assert.deepEqual(JSON.parse(patchRequest.input.keys[0]).slice(3), [sibling, "sibling-rev"]);
  await waitFor(() => assert.equal(row(siblingLabel)?.getAttribute("aria-selected"), "true"));
  assert.equal(row("b.ts").getAttribute("aria-selected"), "false");
  fireEvent.click(slot.getByText("Comment on file"));
  fireEvent.change(slot.getByLabelText(`Comment on ${sibling} (file-level)`), { target: { value: "Review this" } });
  fireEvent.click(slot.getByLabelText("Viewed"));
  await slot.findByText("b.ts");
  assert.deepEqual(viewed(), [{ path: sibling, revision: "sibling-rev" }]);
  fireEvent.click(slot.getByText("Send to composer"));
  await waitFor(() => assert.match(JSON.stringify(metadata), /Review this/));
  assert.match(slot.inspection.composer.text, /^Existing draft\s+# Annotate review .*Z\n\nChanges · All changes/);
  assert.match(slot.inspection.composer.text, /Main repo: merge base with trunk ace456 → working tree .*HEAD fed987.*Extra repos: working tree, base revisions unavailable/);
  assert.match(slot.inspection.composer.text, /## \.\.\/other\/b.ts \(file-level\)\n\*\*#1\*\* Review this/);
  assert.deepEqual(slot.inspection.composer.submits, []);
  reopen();
  await slot.findByText(/opened file is hidden/);
  assert.equal(slot.queryByLabelText("Viewed"), null);
  fireEvent.click(slot.getByText("Close"));
  const thread = { id: scope.threadId, environment: { id: scope.environmentId } };
  act(() => app.threadActions[0].item({ thread }).run());
  fireEvent.click(await slot.findByLabelText("Show viewed (1)"));
  await waitFor(() => assert.ok(row(siblingLabel)));
  fireEvent.click(row(siblingLabel));
  assert.equal(slot.getByLabelText(`Comment on ${sibling} (file-level)`).value, "Review this");
  fireEvent.click(slot.getByText("Clear all"));
  const confirm = slot.getByRole("dialog", { name: "Clear all notes" });
  assert.match(JSON.stringify(metadata), /Review this/);
  fireEvent.click(within(confirm).getByText("Clear all"));
  await waitFor(() => assert.deepEqual(metadata, {}));
  assert.deepEqual(viewed(), [{ path: sibling, revision: "sibling-rev" }]);
  assert.ok(slot.inspection.sdkCalls.every(call => call.args[0].threadId === "owner"));
});

test("a sibling-only review keeps its original ID through Viewed, copy and unmark", async t => {
  const { slot, viewed, row } = openReview(t, [sibling]);
  await slot.findByText(sibling);
  await waitFor(() => assert.ok(row(siblingLabel)));
  fireEvent.click(slot.getByText("Comment on file"));
  fireEvent.change(slot.getByLabelText(`Comment on ${sibling} (file-level)`), { target: { value: "Sibling" } });
  fireEvent.click(slot.getByLabelText("Viewed"));
  await slot.findByText(/All files are viewed/);
  assert.deepEqual(viewed(), [{ path: sibling, revision: "sibling-rev" }]);
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  assert.ok(slot.inspection.experimental_clipboardWrites[0].text.endsWith("## ../other/b.ts (file-level)\n**#1** Sibling\n"));
  fireEvent.click(slot.getByLabelText("Show viewed (1)"));
  fireEvent.click(slot.getByLabelText("Viewed"));
  await waitFor(() => assert.deepEqual(viewed(), []));
});

test("branch review shares and sends the same Markdown as Copy, including hidden notes", async t => {
  const { slot } = openReview(t, [sibling]);
  await slot.findByText(sibling);
  fireEvent.change(slot.getByLabelText("Comparison"), { target: { value: "branch_committed" } });
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText(`Comment on ${sibling} (file-level)`), { target: { value: "Check this" } });
  fireEvent.click(slot.getByLabelText("Viewed"));
  await slot.findByText(/All files are viewed/);
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  const copied = slot.inspection.experimental_clipboardWrites[0].text;
  assert.match(copied, /Branch committed · Main repo: merge base with trunk ace456 → HEAD fed987/);
  assert.ok(copied.endsWith(`## ${sibling} (file-level)\n**#1** Check this\n`));
  assert.deepEqual(writes(slot), []);
  fireEvent.click(slot.getByText("Share as file"));
  await slot.findByText("Path added to draft");
  const [{ path, content }] = writes(slot);
  assert.equal(content.replace(generated, ""), copied.replace(generated, ""));
  assert.equal(slot.inspection.composer.text, `Existing draft\n\n${instruction(path)}`);
  fireEvent.click(slot.getByText("Send to composer"));
  assert.ok(slot.inspection.composer.text.replace(generated, "").trimEnd().endsWith(copied.replace(generated, "").trimEnd()));
  assert.equal(writes(slot).length, 1);
  assert.deepEqual(slot.inspection.composer.submits, []);
});

for (const labels of [["", "../other"], [""]]) {
  test(`a different patch at the only matching path needs a choice (${labels.length} repos listed)`, async t => {
    const { slot, row, viewed } = openReview(t, ["b.ts"], false, labels);
    await waitFor(() => assert.ok(row("b.ts")));
    assert.equal(slot.queryAllByLabelText("Viewed").length, 0);
    assert.equal(slot.queryAllByText("Comment on file").length, 0);
    assert.deepEqual(viewed(), []);
    fireEvent.click(row("b.ts"));
    fireEvent.click(slot.getByLabelText("Viewed"));
    await waitFor(() => assert.deepEqual(viewed(), [{ path: "b.ts", revision: "main-rev" }]));
  });
}

test("identical patches require a choice even with a literal ↑ directory", async t => {
  const { slot, row } = openReview(t, ["b.ts", sibling, siblingLabel], true);
  await slot.findByText(/Choose a file in the tree/);
  await waitFor(() => assert.ok(row(siblingLabel)));
  assert.equal(slot.queryByLabelText("Viewed"), null);
  assert.equal(slot.queryByText("Comment on file"), null);
  fireEvent.click(row(siblingLabel));
  await slot.findByText(sibling);
  fireEvent.click(row("%2191/other/b.ts"));
  await slot.findByText(siblingLabel);
  fireEvent.click(row("b.ts"));
  await slot.findByText("b.ts");
});

const nonGit = { outcome: "not_applicable", reason: "non_git_environment", message: "No Git" };
const storage = "Thread storage · outside workspace";
const text = content => ({ contentEncoding: "utf8", content });

const listed = slot => waitFor(() => assert.equal(slot.getByLabelText("Refresh files").disabled, false));

function openFiles(t, status = nonGit, { environment, clipboard = true, metadata = {} } = {}) {
  const row = { kind: "file", path: "note.txt", folderPath: null };
  const files = {
    folder: "/data/Extra",
    Workspace: text("workspace source"), [storage]: text("stored source"), Extra: text("extra source"),
  };
  const slot = renderSlot(app.appOverlays[0], {}, {
    composer: { scope },
    experimental_copyToClipboard: async () => clipboard,
    environments: environment && { env: { status: "ready", environment } },
    experimental_rpcContract: git.contract,
    rpc: {
      status: () => ({ env: status }),
      files: () => ({ outcome: "available", files: [], initialPatches: [], repos: [], mergeBaseRef: null, truncated: false }),
      viewed: () => ({ files: [] }),
    },
    sdk: {
      environments: {
        paths: ({ query, folders }) => ({
          paths: query && !row.path.includes(query) ? [] :
            [...(folders === "extra" ? [] : [row]), { ...row, folderPath: files.folder }],
          truncated: false,
        }),
        get: () => ({ id: "env", hostId: "machine", projectId: "project", path: "/data/project" }),
        experimental_repos: () => ({ repos: [], truncated: false }),
      },
      projects: { fileContent: () => files.Workspace },
      threads: {
        storagePaths: () => ({ paths: [row] }),
        storageLocation,
        getPluginMetadata: () => metadata,
        updatePluginMetadata: ({ set, remove }) => {
          for (const key of remove ?? []) delete metadata[key];
          return Object.assign(metadata, set);
        },
      },
      files: { ...mockStorage, listPaths: () => ({ paths: [row], truncated: false }), read: ({ hostId, path, rootPath }) => {
        if (hostId === "store" && path === "/store/note.txt" && rootPath === "/store") return files[storage];
        if (hostId === "machine" && ["/data/Extra/note.txt", "/other/Extra/note.txt"].includes(path)) return files.Extra;
        throw Error("Wrong target");
      } },
    },
  });
  t.after(() => {
    const close = slot.queryByText("Close");
    if (close) fireEvent.click(close);
    slot.lifecycle.unmount();
  });
  const action = app.threadActions[0].item({ thread: { id: scope.threadId, environment: { id: "env" } } });
  assert.equal(action.label, "Annotate");
  act(() => action.run());
  const select = async root => {
    await listed(slot);
    const tree = () => slot.container.querySelector("file-tree-container").shadowRoot;
    const folder = [...tree().querySelectorAll("button")].find(item => item.textContent === root);
    if (folder.getAttribute("aria-expanded") === "false") fireEvent.click(folder);
    const file = () => tree().querySelector(`[data-bb-file="${root}/note.txt"]`);
    await waitFor(() => assert.ok(file()));
    fireEvent.click(file());
  };
  return { slot, files, select, metadata };
}

test("Annotate requires a thread environment", () => {
  assert.equal(app.threadActions[0].item({ thread: { id: scope.threadId, environment: null } }), null);
});

test("Files creates a fresh, rooted snapshot on each share and leaves it alone on edit and clear", async t => {
  const { slot, select, metadata } = openFiles(t);
  await select("Workspace");
  fireEvent.click(await slot.findByText("Comment on file"));
  assert.ok(slot.getByText("Share as file").disabled);
  for (const comment of ["First", "Second"]) {
    fireEvent.change(slot.getByLabelText("Comment on Workspace/note.txt (file-level)"), { target: { value: comment } });
    fireEvent.click(slot.getByText("Share as file"));
    await slot.findByText("Path added to draft");
    const { path, content, ...options } = writes(slot).at(-1);
    const [timestamp] = content.match(generated);
    assert.ok(path.startsWith(`/store/annotations/review-${timestamp.replaceAll(":", "-")}-`));
    assert.match(path, /-[a-f0-9]{24}\.md$/);
    assert.deepEqual(options, { hostId: "store", rootPath: "/store", contentEncoding: "utf8",
      createParents: true, expectedSha256: null });
    assert.match(content, /File · Workspace\/note.txt · SHA-256 [a-f0-9]{12}/);
    assert.doesNotMatch(content, /workspace source/);
    assert.ok(content.endsWith(`**#1** ${comment}\n`));
    assert.ok(slot.inspection.composer.text.endsWith(instruction(path)));
  }
  const calls = slot.inspection.sdkCalls.filter(call => ["threads.storageLocation", "files.mkdir", "files.write"].includes(call.method)
    // The file tree looks up the storage folder itself and can cancel that.
    && !call.args[0].signal);
  assert.deepEqual(calls.map(call => call.method), ["threads.storageLocation", "files.mkdir", "files.write",
    "threads.storageLocation", "files.mkdir", "files.write"]);
  assert.deepEqual(calls[0].args[0], { threadId: "owner" });
  assert.deepEqual(calls[1].args[0], { hostId: "store", path: "/store", recursive: true });
  assert.notEqual(writes(slot)[0].path, writes(slot)[1].path);
  fireEvent.click(slot.getByText("Clear all"));
  fireEvent.click(within(slot.getByRole("dialog", { name: "Clear all notes" })).getByText("Clear all"));
  await waitFor(() => assert.deepEqual(metadata, {}));
  assert.deepEqual(slot.inspection.sdkCalls.filter(call => call.method.startsWith("files.") && call.method !== "files.listPaths").map(call => call.method),
    ["files.mkdir", "files.write", "files.mkdir", "files.write"]);
  assert.doesNotMatch(slot.inspection.composer.text, /First|Second/);
  assert.deepEqual(slot.inspection.composer.submits, []);
});

function temporary(t, diff, files, owner = scope) {
  const slot = renderSlot(diff ? app.diffRenderers[0] : app.sourceCodeRenderers[0], {
    Original: () => null, path: "b.ts", overflow: "scroll",
    ...(diff ? { patch: patch("private text"), view: "split" } : { content: "private text", highlightedLines: null }),
  }, { composer: { scope: owner }, sdk: { files, threads: { storageLocation } } });
  t.after(() => slot.lifecycle.unmount());
  fireEvent.click(slot.getByText("Annotate"));
  return slot;
}

test("a temporary review outside a thread can only copy", async t => {
  const slot = temporary(t, false, mockStorage, { kind: "new-thread", projectId: null });
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on b.ts (file-level)"), { target: { value: "Note" } });
  assert.equal(slot.queryByText("Share as file"), null);
  assert.equal(slot.queryByText("Send to composer"), null);
  assert.equal(slot.getByText("Copy to clipboard").disabled, false);
  assert.deepEqual(slot.inspection.sdkCalls, []);
});

test("temporary patch exposes the saved path if the originating composer disappears", async t => {
  const pending = Promise.withResolvers();
  const slot = temporary(t, true, { ...mockStorage, write: () => pending.promise });
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on b.ts (file-level)"), { target: { value: "Patch note" } });
  fireEvent.click(slot.getByText("Share as file"));
  await waitFor(() => assert.equal(writes(slot).length, 1));
  await slot.behavior.setComposerScope({ ...scope, threadId: "other" });
  await act(async () => pending.resolve(written));
  const [{ path, content }] = writes(slot);
  assert.equal((await slot.findByLabelText("Path to copy")).value, path);
  assert.match(content, /Temporary patch · b.ts .*Git revisions unavailable/);
  assert.doesNotMatch(content, /private text|diff --git/);
  assert.equal(slot.inspection.composer.text, "");
  assert.deepEqual(slot.inspection.composer.submits, []);
});

test("temporary source never appends a conflicting path and can retry with a fresh name", async t => {
  let conflict = true;
  const slot = temporary(t, false, { ...mockStorage, write: () => conflict ? { outcome: "conflict", currentSha256: null } : written });
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on b.ts (file-level)"), { target: { value: "Source note" } });
  fireEvent.click(slot.getByText("Share as file"));
  await waitFor(() => assert.equal(slot.inspection.experimental_errorToasts.length, 1));
  assert.equal(slot.inspection.composer.text, "");
  conflict = false;
  fireEvent.click(slot.getByText("Share as file"));
  await slot.findByText("Path added to draft");
  const [first, second] = writes(slot);
  assert.notEqual(first.path, second.path);
  assert.match(second.content, /Temporary file · b.ts .*SHA-256/);
  assert.doesNotMatch(second.content, /private text/);
  assert.equal(slot.inspection.composer.text, instruction(second.path));
});

test("Markdown from another thread shares into the opening composer's storage", async t => {
  const slot = renderSlot(app.fileOpeners[0], {
    Original: () => null, path: "file.md", source: { kind: "thread-storage", threadId: "source" },
  }, { composer: { scope }, sdk: {
    threads: { storageLocation: ({ threadId }) => ({ hostId: threadId, storageRootPath: `/thread files/${threadId}` }) },
    files: { ...mockStorage, read: () => text("# Title") },
  } });
  t.after(() => slot.lifecycle.unmount());
  fireEvent.click(slot.getByText("Annotate"));
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on file.md (file-level)"), { target: { value: "Review" } });
  fireEvent.click(slot.getByText("Share as file"));
  await slot.findByText("Path added to draft");
  assert.equal(slot.inspection.sdkCalls.find(call => call.method === "files.read").args[0].hostId, "source");
  const [{ hostId, path }] = writes(slot);
  assert.equal(hostId, "owner");
  assert.ok(path.startsWith("/thread files/owner/annotations/"));
  assert.equal(slot.inspection.composer.text, instruction(path));
});

test("non-Git opens Files, isolates same-name drafts and rechecks the source before export", async t => {
  const { slot, files, select, metadata } = openFiles(t);
  await select("Workspace");
  assert.deepEqual(slot.inspection.rpcCalls.map(call => call.method), ["status"]);
  assert.equal(slot.queryByRole("alert"), null);
  assert.equal(slot.queryByLabelText("Viewed"), null);
  const comment = async (root, value) => {
    fireEvent.click(await slot.findByText("Comment on file"));
    fireEvent.change(slot.getByLabelText(`Comment on ${root}/note.txt (file-level)`), { target: { value } });
  };
  await comment("Workspace", "First");
  await select("Extra");
  await comment("Extra", "Second");
  await select(storage);
  await comment(storage, "Third");
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  const copied = slot.inspection.experimental_clipboardWrites[0].text;
  assert.ok(copied.includes(`File · ${storage}/note.txt · SHA-256 `));
  assert.equal(copied.slice(copied.indexOf("## ")), `## ${storage}/note.txt (file-level)\n**#1** Third\n`);
  files[storage] = text("new source");
  fireEvent.click(slot.getByText("Share as file"));
  assert.match((await slot.findByLabelText(`Earlier notes on ${storage}/note.txt`)).value, /Third/);
  assert.deepEqual(writes(slot), []);
  assert.equal(slot.inspection.composer.text, "");
  assert.equal(slot.getByText("Send to composer").disabled, true);
  fireEvent.click(slot.getByText("Clear all"));
  fireEvent.click(within(slot.getByRole("dialog", { name: "Clear all notes" })).getByText("Clear all"));
  await select("Workspace");
  assert.equal((await slot.findByLabelText("Comment on Workspace/note.txt (file-level)")).value, "First");
  assert.match(JSON.stringify(metadata), /Second/);
  assert.doesNotMatch(JSON.stringify(metadata), /Third|source|\/data\/|\/store\/|Workspace/);
});

test("Git defaults to Changes and keeps the selected source across mode switches", async t => {
  const { slot, select, files } = openFiles(t, { outcome: "available", workspace: { mergeBase: null } });
  await slot.findByText("No files changed in this comparison.");
  fireEvent.click(slot.getByText("Files"));
  await select("Workspace");
  await slot.findByText("Workspace/note.txt");
  fireEvent.click(slot.getByText("Changes"));
  await slot.findByText("No files changed in this comparison.");
  fireEvent.click(slot.getByText("Files"));
  await slot.findByText("Workspace/note.txt");
  files.Workspace = { contentEncoding: "base64", content: "AA==" };
  await listed(slot);
  fireEvent.click(slot.getByLabelText("Refresh files"));
  await slot.findByText(/Choose a UTF-8 text file/);
  assert.equal(slot.queryByText("Comment on file"), null);
});

for (const action of ["refresh", "switch modes", "clear search"]) {
  test(`a replaced folder with the same label and contents loses selection on ${action}`, async t => {
    const { slot, select, files, metadata } = openFiles(t, { outcome: "available", workspace: { mergeBase: null } });
    await slot.findByText("No files changed in this comparison.");
    fireEvent.click(slot.getByText("Files"));
    await select("Extra");
    fireEvent.click(await slot.findByText("Comment on file"));
    fireEvent.change(slot.getByLabelText("Comment on Extra/note.txt (file-level)"), { target: { value: "Original" } });
    if (action === "switch modes") fireEvent.click(slot.getByText("Changes"));
    if (action === "clear search") {
      fireEvent.change(slot.getByRole("searchbox"), { target: { value: "absent" } });
      await slot.findByText(/^1 file\./);
      assert.equal(slot.getByLabelText("Comment on Extra/note.txt (file-level)").value, "Original");
    }
    files.folder = "/other/Extra";
    if (action === "switch modes") fireEvent.click(slot.getByText("Files"));
    if (action === "clear search") fireEvent.change(slot.getByRole("searchbox"), { target: { value: "" } });
    if (action === "refresh") fireEvent.click(slot.getByLabelText("Refresh files"));
    await listed(slot);
    assert.equal(slot.queryByText("Send to composer"), null);
    await select("Extra");
    await slot.findByText("Comment on file");
    assert.equal(slot.getByText("Send to composer").disabled, true);
    assert.match(JSON.stringify(metadata), /Original/);
    assert.deepEqual(slot.inspection.sdkCalls.filter(call => call.method === "files.read").map(call => call.args[0].path),
      ["/data/Extra/note.txt", "/other/Extra/note.txt"]);
  });
}

test("an extra file exports while filtered out but not after replacement between listings", async t => {
  const { slot, select, files } = openFiles(t);
  await select("Extra");
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on Extra/note.txt (file-level)"), { target: { value: "Keep" } });
  fireEvent.change(slot.getByRole("searchbox"), { target: { value: "absent" } });
  await slot.findByText(/^1 file\./);
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  assert.ok(slot.inspection.experimental_clipboardWrites[0].text.endsWith("## Extra/note.txt (file-level)\n**#1** Keep\n"));
  files.folder = "/other/Extra";
  fireEvent.click(slot.getByText("Send to composer"));
  await slot.findByText(/Could not confirm this file/);
  assert.equal(slot.inspection.composer.text, "");
  assert.equal(slot.inspection.sdkCalls.filter(call => call.method === "files.read").length, 2);
  const searches = slot.inspection.sdkCalls.filter(call => call.method === "environments.paths");
  // The tree lists the main and extra folders once. The export check lists the extra folders again.
  assert.deepEqual(searches.filter(call => !call.args[0].query).map(call => call.args[0].folders), ["main", "extra", "extra"]);
  assert.equal(searches.at(-1).args[0].folders, "extra");
});

test("failed Git status keeps the uncommitted draft and comparison picker available", async t => {
  const { slot } = openFiles(t, { outcome: "failed", message: "Status failed" }, {
    environment: { isGitRepo: true },
    metadata: { 'review.v1.["env",{"type":"uncommitted"}]': [{
      path: "old.txt", revision: "previous", notes: [{ start: 0, end: 0, mark: " ", comment: "Saved" }],
    }] },
  });
  assert.match((await slot.findByLabelText("Earlier notes on old.txt")).value, /Saved/);
  const picker = slot.getByLabelText("Comparison");
  assert.equal(picker.value, "uncommitted");
  assert.equal(slot.getByText("Changes").disabled, false);
  fireEvent.change(picker, { target: { value: "sha" } });
  assert.ok(slot.getByLabelText("Commit SHA"));
});

test("known non-Git skips Git RPCs and switching files cancels an in-flight export", async t => {
  const { slot, select, files } = openFiles(t, nonGit, { environment: { isGitRepo: false }, clipboard: false });
  await select("Workspace");
  assert.deepEqual(slot.inspection.rpcCalls, []);
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on Workspace/note.txt (file-level)"), { target: { value: "Verify" } });
  fireEvent.click(slot.getByText("Copy to clipboard"));
  assert.match((await slot.findByLabelText("Notes to copy")).value, /Verify/);
  fireEvent.click(slot.getByText("Done"));
  const pending = Promise.withResolvers();
  files.Workspace = pending.promise;
  fireEvent.click(slot.getByText("Send to composer"));
  await slot.findByText("Checking file…");
  await select(storage);
  await slot.findByText(storage + "/note.txt");
  await act(async () => pending.resolve(text("workspace source")));
  assert.equal(slot.inspection.composer.text, "");
  assert.ok(slot.getByText(storage + "/note.txt"));
});

test("unavailable Git still lets Files append notes to the owning composer", async t => {
  const { slot, select } = openFiles(t, {
    outcome: "unavailable", failure: { code: "not_git_repo", workspacePath: "/repo", message: "Missing Git" },
  });
  await select("Extra");
  assert.equal(slot.queryByRole("alert"), null);
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on Extra/note.txt (file-level)"), { target: { value: "Check" } });
  fireEvent.click(slot.getByText("Send to composer"));
  await waitFor(() => assert.ok(slot.inspection.composer.text.includes("## Extra/note.txt (file-level)\n**#1** Check")));
  assert.deepEqual(slot.inspection.composer.submits, []);
});

function openProject(t, { sdk = {}, rpc = {} } = {}) {
  const checkouts = {
    "/work/demo": { archive: many(10_001, "scan-"), photos: many(450, "photo-"), src: { deep: { "nested.txt": true } },
      ".config": { "app.json": true }, "main.txt": true, "debug.log": true },
    "/work/tree": { "tree.txt": true },
  };
  const environment = { id: "tree", hostId: "server", path: "/work/tree", branchName: "feature", name: null };
  // What Git does not ignore, at the top level or by search.
  const workspace = path => ({ query }) => ({ truncated: false, paths: (query ? listPaths(checkouts[path], { limit: 10_000, query }).paths
    : Object.keys(checkouts[path]).map(path => ({ kind: "file", path })))
    .filter(row => row.path !== "debug.log").map(row => ({ ...row, folderPath: null })) });
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, {
    composer: { scope: { kind: "new-thread", projectId: null } },
    sdk: {
      projects: {
        list: () => [{ id: "empty", name: "Empty", sources: [] },
          { id: "demo", name: "Demo", sources: [{ hostId: "server", path: "/work/demo", isDefault: true }] }],
        paths: workspace("/work/demo"),
        fileContent: () => text("private text"),
      },
      environments: { list: ({ projectId }) => projectId === "demo" ? [environment] : [], paths: workspace("/work/tree"),
        experimental_repos: () => ({ repos: [], truncated: false }) },
      hosts: { list: () => [{ id: "server", name: "Server" }],
        pathsExist: ({ paths }) => ({ existence: Object.fromEntries(paths.map(path => [path, path === "/work/demo/.git"])) }) },
      files: { listPaths: args => {
        const root = Object.keys(checkouts).find(root => args.path.startsWith(root));
        return listPaths(args.path.slice(root.length + 1).split("/").filter(Boolean)
          .reduce((folder, name) => folder[name], checkouts[root]), args);
      } },
      ...sdk,
    },
    rpc: {
      refSuggestions: () => ({ branches: ["main"], commits: [{ sha: "c".repeat(40), subject: "Latest" }] }),
      ...rpc,
    },
  });
  t.after(() => slot.lifecycle.unmount());
  const tree = () => slot.container.querySelector("file-tree-container")?.shadowRoot;
  const rows = () => [...tree()?.querySelectorAll("button") ?? []];
  const findRow = predicate => waitFor(() => {
    const row = rows().find(predicate);
    assert.ok(row);
    return row;
  });
  return {
    slot, tree, rows, findRow,
    open: async path => fireEvent.click(await findRow(row => row.dataset.bbFile === path)),
    choose: async () => {
      await slot.findByText("Demo");
      fireEvent.change(slot.getByLabelText("Project"), { target: { value: "demo" } });
    },
    compare: async () => {
      fireEvent.click(await slot.findByText("Diff"));
      fireEvent.change(slot.getByLabelText("From ref"), { target: { value: "main" } });
      fireEvent.change(slot.getByLabelText("To ref"), { target: { value: "Current worktree" } });
      fireEvent.click(slot.getByText("Compare"));
    },
  };
}

const compared = { from: "a".repeat(40), to: "worktree", hostId: "server", machine: "Server" };
const added = path => ({ path, previousPath: null, changeKind: "added" });

test("the project page browses a checkout's files and compares two refs without a thread", async t => {
  let edited = "private text";
  const { slot, findRow, open, choose, compare } = openProject(t, { rpc: {
    diffRefs: () => ({ ...compared, files: [added("b.ts")] }),
    refPatch: () => ({ patch: patch(edited) }),
  } });
  const comment = async (path, value) => {
    fireEvent.click(await slot.findByText("Comment on file"));
    fireEvent.change(slot.getByLabelText(`Comment on ${path} (file-level)`), { target: { value } });
    fireEvent.click(slot.getByText("Copy to clipboard"));
    await slot.findByText("Copied");
    return slot.inspection.experimental_clipboardWrites.at(-1).text;
  };
  await choose();
  // The project's own checkout works without an environment.
  await open("Workspace/main.txt");
  assert.match(await comment("main.txt", "Main note"), /File · Demo · \/work\/demo · main\.txt · SHA-256 [\s\S]*## main\.txt \(file-level\)[\s\S]*Main note/);
  assert.equal(slot.queryByText("Share as file"), null);
  fireEvent.change(slot.getByLabelText("Search files"), { target: { value: "nested" } });
  await open("Workspace/src/deep/nested.txt");
  await slot.findByText("src/deep/nested.txt");

  const picker = slot.getByLabelText("Checkout");
  fireEvent.change(picker, { target: { value: within(picker).getByText("feature · /work/tree").value } });
  await open("Workspace/tree.txt");
  await slot.findByText("Comment on file");
  assert.deepEqual(slot.inspection.sdkCalls.filter(call => call.method === "projects.fileContent").at(-1).args[0].environmentId, "tree");

  fireEvent.click(slot.getByText("Diff"));
  // Suggestions: the current worktree, local branches and the latest commits.
  await waitFor(() => assert.deepEqual([...slot.container.querySelectorAll("#annotate-refs option")].map(option => option.value),
    ["Current worktree", "main", "c".repeat(12)]));
  await compare();
  await findRow(row => row.dataset.bbFile === "b.ts");
  const copied = await comment("b.ts", "Diff note");
  assert.match(copied, /Diff · Demo · feature · \/work\/tree · main \(a{12}\) → Current worktree/);
  assert.ok(copied.endsWith("## b.ts (file-level)\n**#1** Diff note\n"));
  // A visit to Files keeps the compared patch and its notes, even if the worktree changes.
  edited = "changed text";
  fireEvent.click(slot.getByText("Files"));
  await findRow(row => row.dataset.bbFile === "Workspace/tree.txt");
  fireEvent.click(slot.getByText("Diff"));
  assert.equal((await slot.findByLabelText("Comment on b.ts (file-level)")).value, "Diff note");
  assert.equal(slot.getByText("Copy to clipboard").disabled, false);
  const checkout = { projectId: "demo", environmentId: "tree" };
  assert.deepEqual(slot.inspection.rpcCalls.filter(call => call.method !== "refSuggestions").map(call => call.input), [
    { checkout, from: { ref: "main" }, to: { worktree: true } },
    { checkout, hostId: "server", from: { ref: "a".repeat(40) }, to: { worktree: true }, path: "b.ts", previousPath: null },
  ]);
  assert.ok(slot.inspection.sdkCalls.every(call => !call.method.startsWith("threads.")));
});

test("a project's Files show every top-level entry, toggles and pages like the Files tab", async t => {
  const { slot, rows, findRow, choose } = openProject(t);
  const names = () => rows().filter(row => row.getAttribute("aria-level") === "2").map(row => row.textContent.replace(/[\ufeff\u200e]/g, ""));
  const note = text => findRow(row => row.textContent.includes(text));
  await choose();
  // The first folder alone exceeds bb's limit.
  await note("… 1 more hidden (ignored)");
  assert.deepEqual(names(), [".config", "archive", "photos", "src", "main.txt", "… 1 more hidden (ignored)"]);
  fireEvent.click(slot.getByLabelText("Show dot files"));
  await note("… 2 more hidden (1 dot entry, 1 ignored)");
  fireEvent.click(slot.getByLabelText("Show ignored"));
  await note("… 1 more hidden (dot entry)");
  assert.deepEqual(names().slice(0, 5), ["archive", "photos", "src", "debug.log", "main.txt"]);
  fireEvent.click(await findRow(row => row.textContent === "photos"));
  await note("… 250 more hidden (not loaded yet)");
  fireEvent.click(await note("Load more"));
  await note("… 50 more hidden (not loaded yet)");
  assert.equal(slot.queryByRole("alert"), null);
});

test("a comparison of more than 10,000 files lists them all and loads only the open patch", async t => {
  const files = [...Array.from({ length: 10_001 }, (_, i) => added(`generated/${i}.ts`)), added("last.ts")];
  const { slot, tree, open, choose, compare } = openProject(t, { rpc: {
    diffRefs: () => ({ ...compared, files }),
    refPatch: ({ path }) => path === "last.ts" ? { patch: patch("last") } : { patch: null },
  } });
  await choose();
  await compare();
  await slot.findByText("10,002 files");
  await slot.findByText(/This patch is larger than 8 MB/);
  // The last row renders once it scrolls into view.
  const scroller = await waitFor(() => {
    const element = tree()?.querySelector("[data-file-tree-virtualized-scroll]");
    assert.ok(element);
    return element;
  });
  scroller.scrollTop = 1e6;
  fireEvent.scroll(scroller);
  await open("last.ts");
  await slot.findByText("last.ts");
  await waitFor(() => assert.deepEqual(slot.inspection.rpcCalls.filter(call => call.method === "refPatch").map(call => call.input.path),
    ["generated/0.ts", "last.ts"]));
  fireEvent.click(await slot.findByText("Comment on file"));
  fireEvent.change(slot.getByLabelText("Comment on last.ts (file-level)"), { target: { value: "Keep" } });
  // The next comparison checks the note's patch before export, without opening the file.
  await compare();
  await slot.findByText(/This patch is larger than 8 MB/);
  await waitFor(() => assert.equal(slot.getByText("Copy to clipboard").disabled, false));
  fireEvent.click(slot.getByText("Copy to clipboard"));
  await slot.findByText("Copied");
  assert.ok(slot.inspection.experimental_clipboardWrites[0].text.endsWith("## last.ts (file-level)\n**#1** Keep\n"));
});
