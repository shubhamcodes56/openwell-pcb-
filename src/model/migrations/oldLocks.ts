// The step from version 7 to 8 (see `projectFile.ts`): locks are Sakura's. Until November 2026 the editor locked every trace, arc and
// via drawn by hand (`draw_trace`'s too), and a board from KiCad brought the locks KiCad had on its footprints, tracks and vias. A lock
// keeps a part or copper out of automatic layout (Re-pack, `relayout_all`, routing from scratch, `clear_routing`), so those held what
// nobody had asked Sakura to hold, and no one could see or take one off once the editor stopped showing locks. Since then only Sakura
// sets one and a KiCad import reads none, and this step takes the old ones off, once: every trace's and via's, and on a project from a
// KiCad board (its `KiCad file version` property) every part's too. A part locked in a project drawn here keeps its lock.
//
// The templates' stay: the ESP32 robot locks the fan-out it routes first on purpose, and a project made from an example keeps that
// copper under the ids the template build numbered (`withStableIds`: `t_8a`, `v_8g`). No other id has a `_` after its letter.

type Json = Record<string, unknown>

const TEMPLATE_ID = /^[tv]_[0-9a-z]+$/

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

const unlockCopper = (items: unknown[]): unknown[] =>
  items.map((item) => {
    if (!isObject(item) || !("locked" in item)) return item
    const { locked: _locked, ...rest } = item
    return typeof rest.id === "string" && TEMPLATE_ID.test(rest.id) ? item : rest
  })

const unlockParts = (components: unknown[]): unknown[] =>
  components.map((c) => {
    if (!isObject(c) || !isObject(c.pcb) || !("locked" in c.pcb)) return c
    const { locked: _locked, ...pcb } = c.pcb
    return { ...c, pcb }
  })

const fromKicadBoard = (project: Json) => Array.isArray(project.properties) && project.properties.some((p) => isObject(p) && p.key === "KiCad file version")

export function oldLocks(project: Json): Json {
  const out = { ...project }
  if (Array.isArray(out.traces)) out.traces = unlockCopper(out.traces)
  if (Array.isArray(out.vias)) out.vias = unlockCopper(out.vias)
  if (fromKicadBoard(out) && Array.isArray(out.components)) out.components = unlockParts(out.components)
  return out
}
