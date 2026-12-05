import { definePluginApp } from "@get-bb/plugin-sdk/app";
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
});
