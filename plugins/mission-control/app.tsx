import { definePluginApp } from "@get-bb/plugin-sdk/app";

function MissionControlPage() {
  return <div className="h-full overflow-auto p-4 md:p-5">
    <p className="text-sm text-muted-foreground">Mission control is not set up yet.</p>
  </div>;
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: "mission-control", title: "Mission control", icon: "Radar", path: "mission-control", component: MissionControlPage });
});
