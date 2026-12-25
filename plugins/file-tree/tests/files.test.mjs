import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

test("Files opens the original path in the thread environment and refreshes", async t => {
  const { window } = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
  t.after(() => window.close());
  for (const key of [
    "window", "document", "Element", "HTMLElement", "HTMLDivElement", "HTMLStyleElement",
    "HTMLTemplateElement", "HTMLButtonElement", "HTMLInputElement", "ShadowRoot", "SVGElement",
    "customElements", "Node", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  ]) globalThis[key] = window[key];
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  // tsx uses the classic JSX runtime for the linked package in node_modules.
  globalThis.React = await import("react");

  const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
  const { fireEvent, waitFor } = await import("@testing-library/react");
  const app = await loadPluginApp(() => import("../app.tsx"));
  const tab = app.tabs.find(tab => tab.title === "Files");
  assert.equal(tab.context.kind, "thread");
  const path = 'docs/guide #1%"雪.md';
  let files = [{ kind: "file", path, folderPath: null }];
  const slot = renderSlot(tab, { threadId: "thread-one", environment: { id: "env-one" } }, {
    sdk: { environments: {
      paths: async () => ({ paths: files, truncated: false }),
      get: async ({ environmentId }) => ({ id: environmentId, hostId: "machine-one" }),
    } },
    openFilePreview: () => true,
  });
  try {
    await slot.findByText("1 file");
    const request = slot.inspection.sdkCalls[0];
    assert.equal(request.method, "environments.paths");
    assert.equal(request.args[0].environmentId, "env-one");
    assert.equal(request.args[0].folders, undefined);
    assert.equal(slot.inspection.sdkCalls.length, 1);
    const tree = slot.container.querySelector("file-tree-container");
    fireEvent.click(tree.shadowRoot.querySelector('[aria-expanded="false"]'));
    const row = await waitFor(() => {
      const file = tree.shadowRoot.querySelector("[data-bb-file]");
      assert.ok(file);
      return file;
    });
    fireEvent.click(row);
    assert.deepEqual(slot.inspection.navigateCalls, [{
      method: "experimental_openFilePreview",
      options: { target: { kind: "workspace", environmentId: "env-one", path }, location: null },
    }]);
    files = [null, "/north/shared", "/south/shared", "/south/shared", "relative"].map(folderPath =>
      ({ kind: "file", path: "README.md", folderPath }));
    files.push({ kind: "file", path: "../outside", folderPath: "/north/shared" });
    fireEvent.click(slot.getByRole("button", { name: "Refresh files" }));
    await slot.findByText("3 files");
    const lookup = slot.inspection.sdkCalls.find(call => call.method === "environments.get");
    assert.equal(lookup.args[0].environmentId, "env-one");
    for (const name of ["Main", "shared ‹ north", "shared ‹ south"]) {
      const root = [...tree.shadowRoot.querySelectorAll('[aria-expanded="false"]')].find(el => el.textContent === name);
      fireEvent.click(root);
      const selector = `[data-bb-file="${name}/README.md"]`;
      await waitFor(() => assert.ok(tree.shadowRoot.querySelector(selector)));
      fireEvent.click(tree.shadowRoot.querySelector(selector));
    }
    assert.deepEqual(slot.inspection.navigateCalls.slice(1).map(call => call.options.target), [
      { kind: "workspace", environmentId: "env-one", path: "README.md" },
      { kind: "host", hostId: "machine-one", path: "/north/shared/README.md" },
      { kind: "host", hostId: "machine-one", path: "/south/shared/README.md" },
    ]);
    files = [];
    fireEvent.click(slot.getByRole("button", { name: "Refresh files" }));
    await slot.findByText("No files in this environment.");
  } finally {
    slot.lifecycle.unmount();
  }
});
