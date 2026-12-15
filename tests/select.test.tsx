// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SchematicEditor } from "../src/editor/schematic/SchematicEditor"
import { customPartId } from "../src/model/customParts"
import { addComponent, createProject } from "../src/model/ops"
import type { CustomPartSpec } from "../src/model/types"
import { PartEditor } from "../src/panels/PartEditor"
import { projectApi } from "../src/store/projectStore"
import { uiApi } from "../src/store/uiStore"
import { dropdownOpen, isTyping } from "../src/ui/keys"
import { Select, type SelectGroup, type SelectOption } from "../src/ui/select"
import { choose, closeDropdown, dropdown, isOpen, openDropdown, optionLabels, shownIn, valueOf } from "./dropdown"

// The editor's dropdown (`src/ui/select.tsx`), in place of the browser's `<select>`: what it shows, what a pick does, the
// keyboard, and the keys it keeps from the canvas and the dialogs while it has them.

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const mount = (ui: ReactElement) => act(() => root.render(ui))

beforeEach(() => {
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  projectApi().close()
  uiApi().clearSelection()
  uiApi().setSchTool("select")
  uiApi().openPartEditor(null)
})

const FRUIT: SelectOption[] = [
  { value: "apple", label: "Apple" },
  { value: "pear", label: "Pear", disabled: true, title: "Out of season" },
  { value: "plum", label: "Plum" },
]

/** A dropdown that keeps what is picked, as a panel does through its store. */
function Fruit({ start = "apple", onPick, placeholder, options = FRUIT }: { start?: string; onPick?: (v: string) => void; placeholder?: string; options?: (SelectOption | SelectGroup)[] }) {
  const [value, setValue] = useState(start)
  return <Select aria-label="Fruit" value={value} placeholder={placeholder} options={options} onValueChange={(v) => (onPick?.(v), setValue(v))} />
}

/** A key pressed on `target`, bubbling to the window as a real one does. */
const key = (target: EventTarget, k: string) => act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })))

/** The open list's option with this value. */
const option = (value: string) => document.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`)!

describe("the dropdown", () => {
  it("is a combobox showing the chosen label; a press lists the options with it ticked, and a new pick changes it (the same one calls nothing)", () => {
    const picked = vi.fn()
    mount(<Fruit onPick={picked} />)
    const b = dropdown("Fruit")!
    expect([b.tagName, shownIn(b), valueOf(b), isOpen(b)]).toEqual(["BUTTON", "Apple", "apple", false])
    openDropdown(b)
    expect(optionLabels(b)).toEqual(["Apple", "Pear", "Plum"])
    expect(option("apple").getAttribute("aria-selected")).toBe("true")
    choose(b, "apple")
    expect(picked).not.toHaveBeenCalled()
    choose(b, "plum")
    expect(picked.mock.calls).toEqual([["plum"]])
    expect([shownIn(b), isOpen(b)]).toEqual(["Plum", false])
  })

  it("won't take a disabled option, shows Mixed for a value none has, shows an empty value as itself, and an unknown one as the first it could pick", () => {
    const picked = vi.fn()
    mount(<Fruit onPick={picked} />)
    openDropdown("Fruit")
    expect([option("pear").getAttribute("aria-disabled"), option("pear").title]).toEqual(["true", "Out of season"])
    choose("Fruit", "pear")
    expect(picked).not.toHaveBeenCalled()

    mount(<Fruit key="mixed" start={"\u0000mixed"} placeholder="Mixed" onPick={picked} />)
    expect([shownIn("Fruit"), valueOf("Fruit")]).toEqual(["Mixed", ""])
    openDropdown("Fruit")
    expect(document.querySelectorAll('[role="option"][aria-selected="true"]')).toHaveLength(0)
    choose("Fruit", "apple")
    expect(picked.mock.calls).toEqual([["apple"]])

    mount(<Fruit key="none" start="" placeholder="Mixed" options={[{ value: "", label: "None" }, ...FRUIT]} />)
    expect(shownIn("Fruit")).toBe("None")
    mount(<Fruit key="unknown" start="banana" />)
    expect(shownIn("Fruit")).toBe("Apple")
  })

  it("lists groups under their headings, as an optgroup does", () => {
    const groups: SelectGroup[] = [
      { label: "Copper", options: [{ value: "F.Cu", label: "Top" }] },
      { label: "Silkscreen", options: [{ value: "F.SilkS", label: "Top silk" }] },
    ]
    mount(<Fruit start="F.Cu" options={groups} />)
    openDropdown("Fruit")
    const heading = (g: Element) => document.getElementById(g.getAttribute("aria-labelledby")!)?.textContent
    expect([...document.querySelectorAll('[role="group"]')].map((g) => [heading(g), [...g.querySelectorAll('[role="option"]')].map((o) => o.textContent)])).toEqual([
      ["Copper", ["Top"]],
      ["Silkscreen", ["Top silk"]],
    ])
  })

  it("is off when disabled, and sends its value with its form by its name", () => {
    mount(
      <form>
        <Select aria-label="Fruit" name="fruit" value="plum" options={FRUIT} onValueChange={() => {}} />
        <Select aria-label="Off" value="apple" options={FRUIT} disabled onValueChange={() => {}} />
      </form>,
    )
    expect(new FormData(host.querySelector("form")!).get("fruit")).toBe("plum")
    expect(dropdown("Off")!.disabled).toBe(true)
    act(() => void dropdown("Off")!.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(isOpen("Off")).toBe(false)
  })

  it("takes the keyboard: ArrowDown opens it at the chosen option, the arrows move, Enter picks", async () => {
    const picked = vi.fn()
    mount(<Fruit onPick={picked} />)
    const b = dropdown("Fruit")!
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    const focused = () => document.activeElement as HTMLElement
    act(() => b.focus())
    key(b, "ArrowDown")
    await settle()
    expect(focused().dataset.value).toBe("apple")
    key(focused(), "ArrowDown")
    key(focused(), "ArrowDown")
    await settle()
    key(focused(), "Enter")
    expect(picked.mock.calls).toEqual([["plum"]])
    expect(isOpen(b)).toBe(false)
  })
})

describe("the keys a dropdown keeps from the canvas and the dialogs", () => {
  /** A schematic with a part selected, and a dropdown in a panel beside it. */
  function open() {
    const made = addComponent(createProject("keys"), "resistor", { sch: { x: 0, y: 0 } })
    projectApi().open(made.project)
    mount(
      <>
        <SchematicEditor />
        <Fruit />
      </>,
    )
    act(() => uiApi().select([`c:${made.component.id}`]))
    return made.component.id
  }
  const parts = () => projectApi().project!.components.length
  const at = (target: EventTarget) => ({ target }) as unknown as KeyboardEvent

  it("Delete, a tool's letter and the arrows on its button or open list reach nothing on the canvas", () => {
    const id = open()
    const b = dropdown("Fruit")!
    expect([isTyping(at(b)), isTyping(at(document.body)), dropdownOpen()]).toEqual([true, false, false])
    act(() => b.focus())
    key(b, "Delete")
    expect(parts()).toBe(1)
    openDropdown(b)
    // While the list is open, a key is its own wherever focus is.
    expect([dropdownOpen(), isTyping(at(document.body))]).toEqual([true, true])
    key(option("apple"), "w")
    key(option("apple"), "ArrowDown")
    key(document.body, "Delete")
    expect([uiApi().schTool, parts(), uiApi().selection]).toEqual(["select", 1, [`c:${id}`]])
    closeDropdown(b)
    // The same key on the canvas does delete: the check is the dropdown's, not a deaf editor.
    key(window, "Delete")
    expect(parts()).toBe(0)
  })

  it("Escape closes the open list alone: the tool stays; the next Escape is the canvas's", () => {
    open()
    act(() => uiApi().setSchTool("wire"))
    openDropdown("Fruit")
    key(option("apple"), "Escape")
    expect([isOpen("Fruit"), uiApi().schTool]).toEqual([false, "wire"])
    key(window, "Escape")
    expect(uiApi().schTool).toBe("select")
  })

  it("Escape in a dialog's dropdown closes the list, not the dialog, whose list sits above it", () => {
    const spec: Omit<CustomPartSpec, "id"> = { name: "LDO", description: "", category: "Power", refPrefix: "U", footprint: "sot23_5", pins: [{ number: "1", name: "IN" }], props: {} }
    const part: CustomPartSpec = { id: customPartId(spec), ...spec }
    projectApi().open({ ...createProject("dialog"), parts: [part] })
    act(() => uiApi().openPartEditor(part.id))
    mount(<PartEditor />)
    const dialog = () => document.querySelector('[role="dialog"]')
    openDropdown("Category")
    const list = document.getElementById(dropdown("Category")!.getAttribute("aria-controls")!)!
    expect(list.closest("[data-base-ui-portal]")?.className).toMatch(/z-\[60\]/)
    expect(dialog()!.contains(list)).toBe(false)
    key(list.querySelector('[role="option"]')!, "Escape")
    expect([isOpen("Category"), !!dialog()]).toEqual([false, true])
    key(dropdown("Category")!, "Escape")
    expect(dialog()).toBeNull()
  })
})
