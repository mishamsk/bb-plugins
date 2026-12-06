/**
 * The split while an item is open, on every tab. From 900px the detail takes the room and the
 * list becomes a fixed column beside it (22rem, 24rem from 1200px), where rows switch to their
 * stacked layout; narrower, the detail replaces the list (`hidden` on the list) as a full sheet.
 */
export const SPLIT = {
  list: "hidden @min-[900px]/page:flex @min-[900px]/page:w-[22rem] @min-[1200px]/page:w-[24rem] @min-[900px]/page:shrink-0 @min-[900px]/page:border-r @min-[900px]/page:border-border",
  detail: "w-full min-w-0 flex-1",
} as const;
