// Owner: C. Disk Sweep page. Talks to the server only through `uiContract` (src/shared/contract.ts)
// and refreshes on the `stateChannel` realtime signal. UI modules live under ui/.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { DiskSweepPage, useLowSpaceBadge } from "./ui/page.tsx";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "disk-sweep", title: "Disk Sweep", icon: "disk-sweep/disk", path: "disk-sweep", component: DiskSweepPage,
    experimental_useBadge: useLowSpaceBadge,
  });
});
