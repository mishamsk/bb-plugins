import { experimental_Icon as BbIcon } from "@get-bb/plugin-sdk/app";

/** Stroke glyphs bb does not ship as named icons (24×24, currentColor). */
const PATHS: Record<string, string[]> = {
  external: ["M7 17 17 7", "M8 7h9v9"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  link: ["M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7", "M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"],
};

const BUILT_IN: Record<string, string> = { warning: "AlertTriangle", thread: "MessageSquare", check: "CircleCheck" };

export type CardGlyphName = keyof typeof PATHS | keyof typeof BUILT_IN;

/** The card's glyphs; each plugin keeps its own set for the rest of its page. */
export function CardGlyph({ name, className }: { name: CardGlyphName; className?: string }) {
  const paths = PATHS[name];
  if (!paths) return <BbIcon name={BUILT_IN[name] ?? "Info"} className={className} aria-hidden />;
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    {paths.map(d => <path key={d} d={d} />)}
  </svg>;
}

export const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");
