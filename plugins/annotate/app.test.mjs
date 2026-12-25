import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
// Initialize the SDK's query cache in Node before the fake DOM installs
// window, so its browser eviction timers don't keep the test process alive.
import "@tanstack/react-query";

const { window } = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
after(() => window.close());
for (const key of [
  "window", "document", "Element", "HTMLElement", "HTMLDivElement", "HTMLStyleElement",
  "HTMLTemplateElement", "HTMLButtonElement", "HTMLInputElement", "ShadowRoot", "SVGElement",
  "customElements", "Node", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) globalThis[key] = window[key];
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.CSSStyleSheet = class { replaceSync() {} };
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
globalThis.React = await import("react");

const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, fireEvent, waitFor, within } = await import("@testing-library/react");
const app = await loadPluginApp(() => import("./app.tsx"));
const { git } = await import("./git.ts");
const scope = { kind: "thread", threadId: "owner", environmentId: "env", projectId: "project" };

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
  const repos = labels.map(label => ({ label, error: null }));
  const metadata = {};
  let viewed = [];
  const slot = renderSlot(app.appOverlays[0], {}, {
    composer: { scope, text: "Existing draft" },
    sdk: { threads: {
      getPluginMetadata: () => metadata,
      updatePluginMetadata: ({ set, remove }) => {
        for (const key of remove ?? []) delete metadata[key];
        return Object.assign(metadata, set);
      },
    } },
    experimental_rpcContract: git.contract,
    rpc: {
      status: () => ({ env: { outcome: "available", workspace: { mergeBase: {
        mergeBaseBranch: "trunk", baseRef: "abc123", commits: [],
      } } } }),
      files: () => ({ outcome: "available", files, truncated: false, repos,
        initialPatches: paths.includes("b.ts") ? [
          { path: "b.ts", patch: patch(identical ? "sibling" : "main"), truncated: false },
        ] : [] }),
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
  return { slot, metadata, viewed: () => viewed, row, reopen };
}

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
  assert.match(slot.inspection.composer.text, /^Existing draft\s+## \.\.\/other\/b.ts \(file-level\)\nReview this/);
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
  assert.equal(slot.inspection.experimental_clipboardWrites[0].text, "## ../other/b.ts (file-level)\nSibling\n");
  fireEvent.click(slot.getByLabelText("Show viewed (1)"));
  fireEvent.click(slot.getByLabelText("Viewed"));
  await waitFor(() => assert.deepEqual(viewed(), []));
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
