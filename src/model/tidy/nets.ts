import { naturalCompare } from "../../lib/natural"
import { bareName, computeConnectivity, pinKey, type SchematicConnectivity } from "../connectivity"
import { isSchematicPart, powerNetName, schematicPins, unitOwners } from "../instances"
import { findPart } from "../library"
import { AUTO_NET_NAME } from "../merges"
import { fieldsInFrame, hasFieldPlaces } from "../symbolDrawing"
import type { ComponentInstance, NetStyle, Project } from "../types"
import { portProblem, type PortVia, type RailKind } from "./shapes"

// The nets as Tidy needs them: which pin is on which, which are supply rails (drawn with power
// and ground ports), and names for the unnamed ones that end up needing a label.

export interface TidyNet {
  /** The net's id in `computeConnectivity`. */
  id: string
  name: string
  /** Named by a label or port, rather than after one of its pins. */
  named: boolean
  /**
   * Named by someone other than Tidy: a name that isn't the one Tidy gives an unnamed net it
   * labels (`nameForNet`), nor the editor's own (`Net-(R1-2)`). Where parts go never hangs on a
   * name Tidy gave, so a second tidy makes every choice the first one did.
   */
  given: boolean
  /**
   * Named only by a name `connect` made up (`NET3`, `madeUpNets`): drawn as an unnamed net, keeping
   * the name only where it needs a label.
   */
  madeUp: boolean
  rail: RailKind | null
  /**
   * The power symbol brought in from KiCad that the net's ports are drawn as, when it has one: the
   * ports Tidy draws for the net are that part, not the editor's own (`withPortVias`).
   */
  port?: PortVia
  /** Why Tidy can't draw that symbol (`portProblem`); then Tidy leaves the sheet as it is. */
  portProblem?: string
  /** Pins of every component on it, ports included, as "componentId:pin". */
  pins: string[]
  /**
   * Its first physical pin, as "componentId:pin": what orders nets, since it stays the same when
   * Tidy names a net, so a second tidy makes every choice the first one did.
   */
  key: string
}

export interface NetInfo {
  /** Net id by "componentId:pin", for every pin on a net. */
  pinNet: Map<string, string>
  nets: Map<string, TidyNet>
  /** The connectivity it was read from. */
  conn: SchematicConnectivity
  /** The names of the sheet symbols' entries on each net, by net id: names the net has from its entries alone, which Tidy never draws as labels of their own. */
  entryNames: Map<string, Set<string>>
}

/** The names of the sheet symbols' entries on each net, by net id. */
function entryNamesOf(project: Project, conn: SchematicConnectivity): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  if (!conn.sheetPinNet) return out
  const symbols = new Map((project.sheetSymbols ?? []).map((s) => [s.id, s]))
  for (const [key, id] of conn.sheetPinNet) {
    const [, symbolId, pinId] = key.split("|")
    const name = symbols.get(symbolId)?.pins.find((p) => p.id === pinId)?.name.trim()
    if (name) (out.get(id) ?? out.set(id, new Set()).get(id)!).add(name)
  }
  return out
}

/**
 * The name to type on a label of a net that only an entry names: the entry's (`SDA`, where the connectivity calls the net `/SDA`). An entry
 * names its net as a label of its text on its sheet would, so a label of that text names it the same. Null for a net a label or port names.
 */
function entryName(net: SchematicConnectivity["nets"][number], names: Set<string> | undefined): string | null {
  if (!names?.size || !net.named || net.label || net.power) return null
  const sorted = [...names].sort(naturalCompare)
  return sorted.find((n) => net.name === n || net.name.endsWith(`/${n}`)) ?? sorted[0]
}

const GROUND = /^(A|D|P|S|C)?GND([_-]?[A-Z0-9]*)?$|^GND[A-Z0-9_]*$|^VSS[A-Z0-9_]*$|^0V$|^GROUND$|^EARTH$|^CHASSIS[A-Z0-9_]*$/i
/** Names of supplies. Not VOUT, which a sheet's output is often called: that is a supply by what drives it (`convertedNets`) or its pins. */
const SUPPLY =
  /^\+?\d+(\.\d+)?V\d*(_[A-Z0-9]+)?$|^\+?\d+V\d+$|^V\d+(_\d+)?(_[A-Z0-9]+)?$|^V\d+V\d+$|^[+-]?(VCC|VDD|VBUS|VIN|VBAT|VSYS|VMOT|VM|VPP|VCCIO|VDDIO|IOVDD|AVDD|DVDD|AVCC|DVCC|VREG|VEXC|VLED|VUSB|VRAW|VSUPPLY|VPWR|VLOAD|VBOOST|VAUX|VCHG|VSOLAR)([_-]?[A-Z0-9]*)$|_(VCC|VDD|VIN)$/i
/** Names of a rail's sense, divider or enable lines, which are signals: VBAT_SNS, VBUS_DET. */
const NOT_SUPPLY = /SNS|SENSE|DET|MON|_DIV|_FB$|_ADC|_EN$|_OK$|_PG$/i

/**
 * Ground, a supply, or neither: from the ports on the net, then its name, then the kinds of the
 * pins on it, then what drives it (`made`: a converter's output, `convertedNets`). Boards brought in
 * from elsewhere have no ports and no pin kinds, so the name is often all there is.
 */
function railOf(name: string, kinds: Set<string>, ports: Set<string>, made = false): RailKind | null {
  if (ports.has("ground")) return "ground"
  if (ports.has("power")) return GROUND.test(name) ? "ground" : "power"
  if (GROUND.test(name)) return "ground"
  if (kinds.has("ground") && !kinds.has("power")) return "ground"
  if (SUPPLY.test(name) && !NOT_SUPPLY.test(name)) return "power"
  if ((kinds.has("power") || made) && !NOT_SUPPLY.test(name)) return "power"
  return null
}

/** A regulator's switch pin, and the pins that make a part with one a switching regulator: an input, and feedback or an enable. */
const SWITCH_PIN = /^(SW|LX|PH)\d*$/i
const SWITCHER_IN = /^V?IN\d*$/i
const SWITCHER_CONTROL = /^(FB|VFB|ADJ|EN|COMP)$/i

/** A two-pin part a converter's power runs through: an inductor or a ferrite, or a diode that isn't an LED. */
function inPowerPath(c: ComponentInstance): boolean {
  const part = findPart(c.partId)
  if (!part || part.powerNet || part.pins.length !== 2) return false
  if (part.refPrefix === "L" || part.refPrefix === "FB") return true
  return part.refPrefix === "D" && part.id !== "led" && !/led/i.test(`${part.name} ${part.description ?? ""}`)
}

/**
 * The nets a switching converter makes, by id: past an inductor or a diode (not an LED) from a
 * regulator's switch pin (SW, LX or PH, on a part with an input and a feedback or enable pin). A
 * boost's output behind its diode, a buck's behind its inductor, and the input a boost's inductor
 * hangs from: supplies whatever they are called (VOUT, BOOST_OUT), which neither their names nor
 * their pins (a diode, capacitors, a divider, a header) said.
 */
function convertedNets(project: Pick<Project, "components">, pinNet: Map<string, string>): Set<string> {
  const pinsOn = new Map<string, string[]>()
  for (const [key, id] of pinNet) (pinsOn.get(id) ?? pinsOn.set(id, []).get(id)!).push(key)
  const byId = new Map(project.components.map((c) => [c.id, c]))
  const out = new Set<string>()
  for (const c of project.components) {
    const part = findPart(c.partId)
    if (!part || part.pins.length < 4) continue
    const names = part.pins.map((p) => p.name.trim())
    if (!names.some((n) => SWITCHER_IN.test(n)) || !names.some((n) => SWITCHER_CONTROL.test(n))) continue
    for (const p of part.pins) {
      if (!SWITCH_PIN.test(p.name.trim())) continue
      const sw = pinNet.get(pinKey(c.id, p.number))
      for (const key of sw ? pinsOn.get(sw) ?? [] : []) {
        const via = byId.get(key.slice(0, key.lastIndexOf(":")))
        if (!via || !inPowerPath(via)) continue
        for (const q of findPart(via.partId)!.pins) {
          const far = pinNet.get(pinKey(via.id, q.number))
          if (far && far !== sw) out.add(far)
        }
      }
    }
  }
  return out
}

/**
 * A net's rail with the style chosen for it: drawn with labels it is no rail, drawn with ports it
 * is one, ground when its name says so.
 */
function styledRail(style: NetStyle | undefined, name: string, found: RailKind | null): RailKind | null {
  if (style === "label") return null
  if (style === "port") return found ?? (GROUND.test(name) ? "ground" : "power")
  return found
}

/**
 * How Tidy would draw the net `connect` puts these pins on under `name`: with ground or power ports, or with labels (null), so the
 * two draw a net alike (an agent asked for GND got a GND label, where Tidy draws a ground symbol). The pins on the nets it joins, and
 * the ports there, count as they do in `netInfo`, and so does the style chosen for the name; a net a local or hierarchical label
 * names stays labels. A project named as KiCad names its nets is left to labels: a port there names a net on every sheet, where the
 * label `connect` draws names it on its own.
 */
export function connectRail(project: Project, conn: SchematicConnectivity, pins: string[], name: string): RailKind | null {
  if (project.netNames) return null
  const ids = new Set(pins.map((k) => conn.pinNet.get(k)).filter((id): id is string => !!id))
  for (const net of conn.nets) if (net.named && bareName(net) === name) ids.add(net.id)
  const nets = conn.nets.filter((n) => ids.has(n.id))
  if (nets.some((n) => n.label?.kind === "local" || n.label?.kind === "hierarchical")) return null
  const byId = new Map(project.components.map((c) => [c.id, c]))
  const kinds = new Set<string>()
  const ports = new Set<string>()
  const keys = new Set([...pins, ...nets.flatMap((n) => n.pins.map((p) => pinKey(p.componentId, p.pin)))])
  for (const key of keys) {
    const i = key.lastIndexOf(":")
    const part = findPart(byId.get(key.slice(0, i))?.partId ?? "")
    if (!part) continue
    if (part.powerNet) ports.add(part.id === "ground" ? "ground" : "power")
    else {
      const kind = part.pins.find((p) => p.number === key.slice(i + 1))?.kind
      if (kind) kinds.add(kind)
    }
  }
  // A name `connect` made up says nothing of what the net is, as in `netInfo`; a name someone gave a converter's output makes it a supply.
  const madeUp = AUTO_NET_NAME.test(name) && !ports.size
  const converted = convertedNets(project, conn.pinNet)
  return styledRail(project.netStyles?.[name], name, railOf(madeUp ? "" : name, kinds, ports, !madeUp && nets.some((n) => converted.has(n.id))))
}

/** The nets of a project, with their rails. */
export function netInfo(project: Project): NetInfo {
  const conn = computeConnectivity(project)
  let pinNet = new Map(conn.pinNet)
  // A pin of a unit is listed under the part's own component as well (`unitOwners`); Tidy works with
  // what each component draws, so a pin is on the component that draws it and on no other.
  if (unitOwners(project.components).size) {
    const drawn = new Set<string>()
    for (const c of project.components) for (const p of schematicPins(c)) drawn.add(pinKey(c.id, p.pin))
    pinNet = new Map([...pinNet].filter(([k]) => drawn.has(k)))
  }
  const nets = new Map<string, TidyNet>()
  const byId = new Map(conn.nets.map((n) => [n.id, n]))
  const pinsOf = new Map<string, string[]>()
  for (const [pin, id] of pinNet) pinsOf.set(id, [...(pinsOf.get(id) ?? []), pin])
  const refOf = new Map(project.components.map((c) => [c.id, c.ref]))
  const byComp = new Map(project.components.map((c) => [c.id, c]))
  const portIds = new Set(project.components.filter((c) => findPart(c.partId)?.powerNet).map((c) => c.id))
  const madeUp = madeUpNets(conn)
  const converted = convertedNets(project, pinNet)
  const entryNames = entryNamesOf(project, conn)
  const kinds = new Map<string, Set<string>>()
  const ports = new Map<string, Set<string>>()
  /** The power symbols from KiCad on each net, by part, with the first one of each: what its ports are drawn as. */
  const imported = new Map<string, Map<string, { count: number; first: ComponentInstance }>>()
  for (const c of project.components) {
    const part = findPart(c.partId)
    if (!part) continue
    for (const p of part.pins) {
      const id = pinNet.get(pinKey(c.id, p.number))
      if (!id) continue
      if (part.powerNet) {
        const set = ports.get(id) ?? new Set()
        ports.set(id, set.add(part.id === "ground" ? "ground" : "power"))
        if (hasFieldPlaces(part)) {
          const byPart = imported.get(id) ?? new Map()
          const seen = byPart.get(part.id)
          byPart.set(part.id, { count: (seen?.count ?? 0) + 1, first: seen?.first ?? c })
          imported.set(id, byPart)
        }
      } else if (p.kind) {
        const set = kinds.get(id) ?? new Set()
        kinds.set(id, set.add(p.kind))
      }
    }
  }
  for (const [id, pins] of pinsOf) {
    const net = byId.get(id)
    if (!net) continue
    // By designator rather than id, so a copy of a sheet tidies as the sheet does.
    const physical = pins.filter((k) => !portIds.has(k.slice(0, k.lastIndexOf(":")))).map((k) => `${refOf.get(k.slice(0, k.lastIndexOf(":")))}:${k.slice(k.lastIndexOf(":") + 1)}|${k}`)
    // The name the net goes by in the editor, kept as it is: where a net has several names, Tidy
    // draws only this one and says which others it dropped.
    const base = baseName(byComp, pins)
    const byEntry = entryName(net, entryNames.get(id))
    const made = !net.named || madeUp.has(id) || /^Net-\(.+\)$/.test(net.name) || net.name === base || (net.name.startsWith(`${base}_`) && /^\d+$/.test(net.name.slice(base.length + 1)))
    nets.set(id, {
      id,
      key: [...physical].sort()[0] ?? id,
      // What a label or port is typed to give the net its name: in a project named as KiCad names its nets, `NAME` for the net `/NAME`.
      name: byEntry ?? bareName(net),
      named: net.named,
      given: !made,
      madeUp: madeUp.has(id),
      // A pin alone on an unnamed net (a stub off a supply pin) is on nothing: never a rail, or
      // the port Tidy would draw there would name it and join it to whatever shares that name.
      // A name Tidy made up says nothing of what the net is: the pins and ports on it do.
      // A net a local label names stays one: a power port in its place would name it NAME where KiCad names it /NAME.
      // A choice someone made for the net's name (`Project.netStyles`) wins over the rest.
      // A net only an entry names stays labels too: a port in its place would give it a name of its own, as a local label's net.
      rail:
        (!net.named && pins.length < 2) || net.label?.kind === "local" || net.label?.kind === "hierarchical" || byEntry !== null
          ? null
          : styledRail(
              project.netStyles?.[bareName(net)],
              bareName(net),
              // A converter's output is a supply by what drives it, once someone has named it: unnamed, a port would show a name Tidy made up.
              railOf(made && !ports.get(id)?.size ? "" : bareName(net), kinds.get(id) ?? new Set(), ports.get(id) ?? new Set(), !made && converted.has(id)),
            ),
      pins,
      ...portOf(imported.get(id)),
    })
  }
  return { pinNet, nets, conn, entryNames }
}

/**
 * The nets whose one name is one `connect` made up (`NET3`), by id. Such a name says nothing of its
 * net, so Tidy draws the net as an unnamed one, keeps the name only where the net needs a label, and
 * lets it go where it doesn't; the board's references follow the net (`renameNets`).
 */
export function madeUpNets(conn: SchematicConnectivity): Set<string> {
  const several = new Set(conn.conflicts.map((c) => c.netId))
  return new Set(conn.nets.filter((n) => n.named && !several.has(n.id) && AUTO_NET_NAME.test(n.name)).map((n) => n.id))
}

/** The imported power symbol a net's ports are drawn as: the one most of them are, the first by part id on a tie. */
function portOf(found: Map<string, { count: number; first: ComponentInstance }> | undefined): Pick<TidyNet, "port" | "portProblem"> {
  if (!found) return {}
  const [partId, { first }] = [...found].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0]
  const problem = portProblem(partId)
  // The places are kept in the symbol's frame: a port Tidy draws is turned its own way, and its fields turn with it.
  return { port: { partId, ...(first.fields ? { fields: fieldsInFrame(first.fields, first.sch) } : {}) }, ...(problem ? { portProblem: problem } : {}) }
}

/** Physical components: what Tidy arranges. Ports are drawn anew at the pins they serve. */
export const isArranged = (partId: string) => {
  const part = findPart(partId)
  return !part?.powerNet
}

export const isPort = (partId: string) => !!findPart(partId)?.powerNet

/** True for a component a netlist counts: a physical part. */
export const countsInNetlist = (partId: string) => isSchematicPart(findPart(partId))

/** A port's net name. */
export { powerNetName }

/**
 * A name for an unnamed net that needs a label: its most telling pin, as the tscircuit importer
 * names them: a pin with a name on the part with the most pins, as `REF_PIN`.
 */
export function nameForNet(project: Project, net: TidyNet, taken: Set<string>): string {
  const base = baseName(new Map(project.components.map((c) => [c.id, c])), net.pins)
  let name = base
  for (let i = 2; taken.has(name); i++) name = `${base}_${i}`
  taken.add(name)
  return name
}

/** The name `nameForNet` starts from: `REF_PIN` of the net's most telling pin. */
function baseName(byId: Map<string, ComponentInstance>, pins: string[]): string {
  const candidates = pins
    .map((key) => {
      const i = key.lastIndexOf(":")
      const c = byId.get(key.slice(0, i))
      const part = c && findPart(c.partId)
      const pin = key.slice(i + 1)
      // The function the pin is switched to, where the symbol has alternates, names its net.
      const pinName = (part && c.pinAlt?.[pin] ? schematicPins(c, part).find((p) => p.pin === pin)?.name : undefined) ?? part?.pins.find((p) => p.number === pin)?.name ?? pin
      return c && part && !part.powerNet ? { ref: c.ref, pin, pinName, count: part.pins.length } : null
    })
    .filter((x): x is { ref: string; pin: string; pinName: string; count: number } => !!x)
  const numeric = (s: string) => /^\d+$/.test(s)
  candidates.sort(
    (a, b) =>
      Number(numeric(a.pinName)) - Number(numeric(b.pinName)) ||
      b.count - a.count ||
      naturalCompare(a.ref, b.ref) ||
      naturalCompare(a.pin, b.pin),
  )
  const best = candidates[0]
  return best ? `${best.ref}_${best.pinName}`.replace(/[^A-Za-z0-9_+\-./]/g, "_") : "NET"
}
