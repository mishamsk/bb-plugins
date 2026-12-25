import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
// Initialize the SDK's query cache in Node before the fake DOM installs
// window, so its browser eviction timers don't keep the test process alive.
import "@tanstack/react-query";

test("expanded diff opens a saved Changes review and appends hidden notes to the owning draft", async t => {
  const { window } = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
  t.after(() => window.close());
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
  const renderer = renderSlot(app.diffRenderers[0], {
    Original: () => null, path: "b.ts", patch: "", view: "split", overflow: "scroll",
  }, { context: { threadId: "focused-elsewhere" }, composer: { scope } });
  const file = { revision: "rev", changeKind: "added", origin: "tracked", loadMode: "auto",
    previousPath: null, additions: 1, deletions: 0, binary: false };
  const files = ["a.ts", "b.ts"].map(path => ({ ...file, path }));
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
      files: () => ({ outcome: "available", files, truncated: false, repos: [], initialPatches: [] }),
      viewed: () => ({ files: viewed }),
      markViewed: ({ path, revision }) => { viewed = [{ path, revision }]; return { ok: true }; },
      patches: ({ keys: [key] }) => {
        const path = JSON.parse(key)[3];
        const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+example\n`;
        return { [key]: { outcome: "available", patch: { path, patch, truncated: false } } };
      },
    },
  });
  try {
    fireEvent.click(renderer.getByText("Annotate changes"));
    await slot.findByText("b.ts");
    assert.equal(slot.getByLabelText("Comparison").value, "all");
    assert.deepEqual(slot.inspection.rpcCalls.filter(call => call.method === "files").map(call => call.input), [{
      environmentId: "env", target: { type: "all", mergeBaseBranch: "trunk" }, ignoreWhitespace: false,
    }]);
    assert.deepEqual(viewed, []);
    fireEvent.click(slot.getByText("Comment on file"));
    fireEvent.change(slot.getByLabelText("Comment on b.ts (file-level)"), { target: { value: "Review this" } });
    fireEvent.click(slot.getByLabelText("Viewed"));
    await slot.findByText("a.ts");
    assert.deepEqual(viewed, [{ path: "b.ts", revision: "rev" }]);
    fireEvent.click(slot.getByText("Send to composer"));
    await waitFor(() => assert.match(JSON.stringify(metadata), /Review this/));
    assert.match(slot.inspection.composer.text, /^Existing draft\s+## b.ts \(file-level\)\nReview this/);
    assert.deepEqual(slot.inspection.composer.submits, []);
    const thread = { id: scope.threadId, environment: { id: scope.environmentId } };
    act(() => app.threadActions[0].item({ thread }).run());
    fireEvent.click(await slot.findByLabelText("Show viewed (1)"));
    const tree = slot.container.querySelector("file-tree-container");
    await waitFor(() => assert.ok(tree.shadowRoot.querySelector('[data-bb-file="b.ts"]')));
    fireEvent.click(tree.shadowRoot.querySelector('[data-bb-file="b.ts"]'));
    assert.equal(slot.getByLabelText("Comment on b.ts (file-level)").value, "Review this");
    fireEvent.click(slot.getByText("Clear all"));
    const confirm = slot.getByRole("dialog", { name: "Clear all notes" });
    assert.match(JSON.stringify(metadata), /Review this/);
    fireEvent.click(within(confirm).getByText("Clear all"));
    await waitFor(() => assert.deepEqual(metadata, {}));
    assert.deepEqual(viewed, [{ path: "b.ts", revision: "rev" }]);
    assert.ok(slot.inspection.sdkCalls.every(call => call.args[0].threadId === "owner"));
  } finally {
    slot.lifecycle.unmount();
    renderer.lifecycle.unmount();
  }
});
