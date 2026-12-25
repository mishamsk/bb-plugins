import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

test("Files searches and previews exact targets across roots", async t => {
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
  const storage = "Thread storage · outside workspace";
  const row = (folderPath = null) => ({ kind: "file", path, folderPath });
  let files = [row(), row("/north/shared"), row("/south/shared"), row("/north/shared"),
    row("/extra/Workspace"), row("/extra/" + storage), row("relative"), { ...row(), path: "../outside" }];
  let stored = [row(), { ...row(), path: "/outside" }];
  const slot = renderSlot(tab, { threadId: "thread-one", environment: { id: "env-one" } }, {
    sdk: {
      environments: {
        paths: async () => ({ paths: files, truncated: false }),
        get: async ({ environmentId }) => ({ id: environmentId, hostId: "machine-one" }),
      },
      threads: { storagePaths: async () => {
        if (!stored) throw new Error("unavailable");
        return { paths: stored, truncated: false };
      } },
    },
    openFilePreview: () => true,
  });
  t.after(() => slot.lifecycle.unmount());
  const shadow = () => slot.container.querySelector("file-tree-container").shadowRoot;
  const findRow = predicate => waitFor(() => {
    const item = [...shadow().querySelectorAll("button")].find(predicate);
    assert.ok(item);
    return item;
  });
  const expand = async name => fireEvent.click(await findRow(item =>
    item.getAttribute("aria-expanded") === "false" && item.textContent === name));
  const file = name => findRow(item => item.dataset.bbFile === name + "/" + path);
  const refresh = () => fireEvent.click(slot.getByRole("button", { name: "Refresh files" }));
  const previews = () => slot.inspection.navigateCalls.map(call => {
    assert.equal(call.method, "experimental_openFilePreview");
    assert.equal(call.options.location, null);
    return call.options.target;
  });

  await slot.findByText("6 files");
  const calls = slot.inspection.sdkCalls;
  const request = method => calls.findLast(call => call.method === method).args[0];
  assert.equal(request("environments.paths").environmentId, "env-one");
  assert.equal(request("environments.paths").folders, undefined);
  assert.equal(request("environments.get").environmentId, "env-one");
  assert.equal(request("threads.storagePaths").threadId, "thread-one");
  assert.equal(request("threads.storagePaths").limit, 10_000);

  for (const name of ["Workspace", storage, "shared ‹ north", "shared ‹ south", "Workspace ‹ extra", storage + " ‹ extra"]) {
    await expand(name);
    await expand("docs");
    fireEvent.click(await file(name));
  }
  assert.deepEqual(previews(), [
    { kind: "workspace", environmentId: "env-one", path },
    { kind: "thread-storage", threadId: "thread-one", path },
    ...["/north/shared", "/south/shared", "/extra/Workspace", "/extra/" + storage].map(root =>
      ({ kind: "host", hostId: "machine-one", path: root + "/" + path })),
  ]);

  files = [row("/south/shared")];
  const search = slot.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "guide" } });
  await slot.findByText("2 files");
  assert.equal(request("environments.paths").query, "guide");
  assert.equal(request("threads.storagePaths").query, "guide");
  fireEvent.click(await file("shared ‹ south"));
  assert.equal(previews().at(-1).path, "/south/shared/" + path);
  fireEvent.click(await file(storage));
  files = [row()];
  refresh();
  await file("Workspace");
  assert.equal((await file(storage)).getAttribute("aria-selected"), "true");
  assert.equal((await file("Workspace")).getAttribute("aria-selected"), "false");

  stored = null;
  refresh();
  await slot.findByText("Could not load thread storage.");
  fireEvent.click(await file("Workspace"));
  assert.deepEqual(previews().at(-1), previews()[0]);
  stored = [];
  files = [];
  refresh();
  await slot.findByText("No matching files.");
  assert.equal(slot.queryByRole("alert"), null);

  stored = [row()];
  slot.lifecycle.rerender(React.createElement(tab.component, { threadId: "thread-two", environment: null }));
  await slot.findByText("1 file");
  assert.equal(request("threads.storagePaths").query, undefined);
  await expand(storage);
  await expand("docs");
  fireEvent.click(await file(storage));
  assert.deepEqual(previews().at(-1), { kind: "thread-storage", threadId: "thread-two", path });
});
