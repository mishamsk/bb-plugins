/** Leave sentence punctuation and surrounding brackets outside the link, preserving balanced paths. */
export function* webLinks(text: string) {
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'`“”‘’]+/gi)) {
    const raw = match[0];
    let extra = raw.split(")").length - raw.split("(").length;
    let end = raw.length;
    while (end > 0) {
      const last = raw[end - 1]!;
      if (last === ")" && extra > 0) extra--;
      else if (!".,;:!?…]}".includes(last)) break;
      end--;
    }
    const href = raw.slice(0, end);
    if (URL.canParse(href)) yield { start: match.index, href };
  }
}
