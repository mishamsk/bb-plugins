/**
 * Where keyboard focus goes around the card modal. Free of React and of DOM globals (callers pass
 * the document), so the rules are tested with fake elements.
 */

/** The bits of an element these rules read; a DOM element has them all. */
export interface FocusElement<E = unknown> {
  closest(selector: string): unknown;
  matches(selector: string): boolean;
  contains(other: E | null): boolean;
  getClientRects(): { length: number };
  focus?(): void;
}
interface FocusRoot<E = FocusElement> {
  querySelectorAll(selector: string): ArrayLike<E>;
  querySelector(selector: string): { focus?(): void } | null;
  activeElement: unknown;
  body: unknown;
}

/** bb's own overlays (⌘K, a file link's menu, its dialogs and popovers). */
const OVERLAY = "[role='menu'], [role='dialog'], [role='alertdialog'], [role='listbox'], [data-radix-popper-content-wrapper]";
/** A part of the page that is present but shut: a closed sheet (the phone sidebar), hidden or inert. */
const SHUT = "[inert], [aria-hidden='true'], [data-state='closed'], [hidden]";
/** A listbox is a popup only inside a popover or when it says it is open; others are plain lists. */
const POPUP_LISTBOX = "[data-radix-popper-content-wrapper], [data-state='open']";

/** Whether an overlay of bb's is open now, other than this dialog: shown, not shut, a real popup. */
export function overlayOpen<E extends FocusElement<E>>(root: FocusRoot<E>, dialog: E): boolean {
  return Array.from(root.querySelectorAll(OVERLAY)).some(element =>
    element !== dialog && !dialog.contains(element) && !element.contains(dialog)
    && element.getClientRects().length > 0
    && !element.closest(SHUT)
    && (!element.matches("[role='listbox']") || Boolean(element.closest(POPUP_LISTBOX))));
}

/** Focus is nowhere: on the page body (its element was disabled or removed) or on nothing. */
export function focusLost(root: Pick<FocusRoot<unknown>, "activeElement" | "body">): boolean {
  return root.activeElement === null || root.activeElement === undefined || root.activeElement === root.body;
}

/**
 * Focus back on the board after the modal: the card's own button, or when the card left the
 * board, the Needs you section, or its tile when no card is left. Answers whether it found one.
 */
export function focusBoard(root: Pick<FocusRoot<unknown>, "querySelector">, ref: string | null): boolean {
  const back = (ref ? root.querySelector(`[data-card="${ref.replace(/["\\]/g, "\\$&")}"]`) : null)
    ?? root.querySelector("[data-focus='needs-you-list']")
    ?? root.querySelector("[data-focus='needs-you-tile']");
  back?.focus?.();
  return Boolean(back);
}
