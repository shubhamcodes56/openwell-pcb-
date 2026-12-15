/**
 * Whose key it is. The canvases' shortcuts and the dialogs listen on the window, so a key pressed in a control reaches them
 * too, and each asks here first.
 */

/**
 * What a dropdown (`ui/select.tsx`) marks its button and its list with: "open" while the list is open, "" otherwise. Its
 * list is in a portal at the end of the page, outside the panel or dialog the button sits in.
 */
export const DROPDOWN_ATTR = "data-dropdown"

/** A dropdown's list is open somewhere on the page, and the keys are its own: arrows move in it, Escape closes it. */
export function dropdownOpen(): boolean {
  return typeof document !== "undefined" && document.querySelector(`[${DROPDOWN_ATTR}="open"]`) !== null
}

/**
 * The key belongs to the control it was pressed in, not to the canvas: typing in a field, or a dropdown's keys (its button
 * has focus, or its list is open: arrows, letters to jump, Enter, Space and Escape are the list's).
 */
export function isTyping(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null
  if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return true
  return (typeof el?.closest === "function" && el.closest(`[${DROPDOWN_ATTR}]`) !== null) || dropdownOpen()
}
