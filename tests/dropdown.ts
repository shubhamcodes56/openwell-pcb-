import { act } from "react"

// Driving the editor's dropdown (`src/ui/select.tsx`) in a test as a user does: press its button, then an option. Its
// button is a combobox named by its aria-label, and it and each option carry the value they stand for (`data-value`).

/** A value as a quoted CSS attribute value (jsdom has no CSS.escape). */
const quoted = (s: string) => JSON.stringify(s)

/** The dropdown's button named `label`, or null. */
export const dropdown = (label: string, within: ParentNode = document) => within.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label=${quoted(label)}]`)

type Target = string | Element | null

const button = (target: Target): HTMLButtonElement => {
  const el = typeof target === "string" ? dropdown(target) : target
  if (!el) throw new Error(`No dropdown ${String(target)}`)
  return el as HTMLButtonElement
}

const name = (target: Target) => button(target).getAttribute("aria-label") ?? String(target)

/** The value the dropdown stands at: "" for none, or for a "Mixed" (its placeholder). */
export const valueOf = (target: Target) => button(target).dataset.value ?? ""

/** The text on its button: the chosen option's label, or the placeholder. */
export const shownIn = (target: Target) => button(target).textContent ?? ""

export const isOpen = (target: Target) => button(target).getAttribute("aria-expanded") === "true"

/** Opens the list, as a press on the button does (a click: Base UI opens on a mouse press a frame later). */
export function openDropdown(target: Target): void {
  const el = button(target)
  if (isOpen(el)) return
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
  })
  if (!isOpen(el)) throw new Error(`${name(el)} did not open`)
}

/** Closes the list with Escape, from its button. */
export function closeDropdown(target: Target): void {
  const el = button(target)
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  })
}

/** The open list's options. */
function optionsOf(target: Target): HTMLElement[] {
  const id = button(target).getAttribute("aria-controls")
  const list = id ? document.getElementById(id) : null
  if (!list) throw new Error(`${name(target)} has no open list`)
  return [...list.querySelectorAll<HTMLElement>('[role="option"]')]
}

/** Reads the options from the list, opening it to look and closing it again. */
function readOptions<T>(target: Target, read: (o: HTMLElement) => T): T[] {
  const was = isOpen(target)
  openDropdown(target)
  const out = optionsOf(target).map(read)
  if (!was) closeDropdown(target)
  return out
}

/** Its options' values, in order. */
export const optionValues = (target: Target) => readOptions(target, (o) => o.dataset.value ?? "")

/** Its options' labels, in order. */
export const optionLabels = (target: Target) => readOptions(target, (o) => o.textContent ?? "")

/** Opens the dropdown and presses the option with `value`, as a user picks one. */
export function choose(target: Target, value: string): void {
  openDropdown(target)
  const option = optionsOf(target).find((o) => o.dataset.value === value)
  if (!option) throw new Error(`${name(target)} has no option ${JSON.stringify(value)}: ${optionsOf(target).map((o) => o.dataset.value).join(", ")}`)
  act(() => {
    option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }))
    option.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }))
    option.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 }))
  })
}
