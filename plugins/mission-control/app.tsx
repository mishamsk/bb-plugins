import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { DocNotesViewer } from "bb-kata-decision-card/doc-viewer.tsx";
import { DOC_VIEWER_ID, DOC_VIEWER_TITLE } from "bb-kata-decision-card/linked.ts";
import { HeaderActions, MissionControlPage, useBlockedBadge } from "./ui/page.tsx";

export default definePluginApp(app => {
  app.slots.navPanel({
    id: "mission-control",
    title: "Mission control",
    icon: "mission-control/radar",
    path: "mission-control",
    component: MissionControlPage,
    headerContent: HeaderActions,
    experimental_useBadge: useBlockedBadge,
  });
  // The card modal's Annotate opens a linked document with this plugin's own copy of the viewer
  // (an opener belongs to the plugin that opens with it). No extensions: bb never picks it itself.
  app.slots.fileOpener({ id: DOC_VIEWER_ID, title: DOC_VIEWER_TITLE, extensions: [], component: DocNotesViewer });
});
