// Copied from mission-control@c265041 (ui/icons.tsx), with extra glyphs.
import { experimental_Icon as BbIcon } from "@get-bb/plugin-sdk/app";

/** Stroke glyphs bb does not ship as named icons (24×24, currentColor). */
const PATHS: Record<string, string[]> = {
  refresh: ["M3 12a9 9 0 0 1 15.5-6.3L21 8", "M21 3v5h-5", "M21 12a9 9 0 0 1-15.5 6.3L3 16", "M8 16H3v5"],
  external: ["M7 17 17 7", "M8 7h9v9"],
  inbox: ["M22 12h-6l-2 3h-4l-2-3H2", "M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"],
  shield: ["M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z", "m9 12 2 2 4-4"],
  slash: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "m4.9 4.9 14.2 14.2"],
  gauge: ["m12 14 4-4", "M3.3 19a10 10 0 1 1 17.4 0"],
  copy: ["M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z", "M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"],
  back: ["m12 19-7-7 7-7", "M19 12H5"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  link: ["M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7", "M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"],
  lock: ["M7 11V7a5 5 0 0 1 10 0v4", "M5 11h14v10H5z"],
  tree: ["M4 4h6v4H4z", "M14 16h6v4h-6z", "M14 9h6v4h-6z", "M7 8v9h7", "M7 11h7"],
  filter: ["M22 3H2l8 9.46V19l4 2v-8.54L22 3z"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "m21 21-4.3-4.3"],
  list: ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
};

const BUILT_IN: Record<string, string> = {
  alert: "AlertCircle", warning: "AlertTriangle", settings: "Settings", info: "Info",
  thread: "MessageSquare", chevron: "ChevronRight", check: "CircleCheck",
};

export type GlyphName = keyof typeof PATHS | keyof typeof BUILT_IN;

export function Glyph({ name, className }: { name: GlyphName; className?: string }) {
  const paths = PATHS[name];
  if (!paths) return <BbIcon name={BUILT_IN[name] ?? "Info"} className={className} aria-hidden />;
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    {paths.map(d => <path key={d} d={d} />)}
  </svg>;
}
