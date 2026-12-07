import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { DocNotesViewer } from "bb-kata-decision-card/doc-viewer.tsx";
import { DOC_VIEWER_ID, DOC_VIEWER_TITLE } from "bb-kata-decision-card/linked.ts";
import { HeaderActions, PANEL_PATH, TaskViewPage } from "./ui/page.tsx";

export default definePluginApp(app => {
  app.slots.navPanel({
    id: "kata-task-view",
    title: "Tasks",
    icon: "kata-task-view/ledger",
    path: PANEL_PATH,
    component: TaskViewPage,
    headerContent: HeaderActions,
  });
  // "Annotate for card" on a decision card's linked Markdown or HTML document. No extensions: bb
  // never picks it for a file by itself; only the card's Annotate opens files with it.
  app.slots.fileOpener({ id: DOC_VIEWER_ID, title: DOC_VIEWER_TITLE, extensions: [], component: DocNotesViewer });
});
