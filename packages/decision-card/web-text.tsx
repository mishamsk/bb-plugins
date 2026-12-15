import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";
import { webLinks } from "./web.ts";

/** Link only plain web URLs. Keep all surrounding text (including markup) literal. */
export function WebText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const { start, href } of webLinks(text)) {
    parts.push(text.slice(cursor, start), <UrlLink key={start} href={href}
      className="relative text-primary underline underline-offset-2 wrap-anywhere hover:opacity-80">{href}</UrlLink>);
    cursor = start + href.length;
  }
  return <>{parts}{text.slice(cursor)}</>;
}
