import type { KeyboardEvent } from "react"

export function onMenuKeyDown(e: KeyboardEvent<HTMLElement>, menu: HTMLElement | null, close: () => void) {
  const items = [...(menu?.querySelectorAll<HTMLElement>("[role^='menuitem']:not([aria-disabled='true'])") ?? [])]
  const at = items.indexOf(document.activeElement as HTMLElement)
  const to =
    e.key === "ArrowDown"
      ? (at + 1) % items.length
      : e.key === "ArrowUp"
        ? (at - 1 + items.length) % items.length
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : null
  if (to !== null) {
    e.preventDefault()
    items[to]?.focus()
  } else if (e.key === "Escape" || e.key === "Tab") {
    if (e.key === "Escape") e.preventDefault()
    close()
  }
}
