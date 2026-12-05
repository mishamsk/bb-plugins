import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { TaskViewPage } from "./ui/page.tsx";

export default definePluginApp(app => {
  app.slots.navPanel({
    id: "kata-task-view",
    title: "Tasks",
    icon: "kata-task-view/ledger",
    path: "tasks",
    component: TaskViewPage,
  });
});
