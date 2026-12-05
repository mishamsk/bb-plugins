/**
 * An app-relative link to another plugin's nav panel. bb has no navigation call for another
 * plugin's panel, so this builds its documented route, `/plugins/<pluginId>/<path>/<subPath>`,
 * in this one place.
 */
export function pluginPanelHref(pluginId: string, path: string, subPath: readonly string[] = []): string {
  return ["", "plugins", pluginId, path, ...subPath].map(segment => segment && encodeURIComponent(segment)).join("/");
}

export const MISSION_CONTROL = { pluginId: "mission-control", path: "mission-control" } as const;
