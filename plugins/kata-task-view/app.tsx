import { definePluginApp } from "@get-bb/plugin-sdk/app";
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
});
