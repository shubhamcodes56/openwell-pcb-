/**
 * What a part looks like as a plain block in the public board pages' 3D view (`boardView3dData`): how tall it stands off the
 * board and what it is made of, guessed from its footprint's name, its reference and its size. The pages say so ("heights
 * estimated"): a board from the corpus comes without its parts' model files, and this is a reading aid, not a model.
 *
 * The heights are the usual ones for each package (a 0805 resistor 0.6 mm, an SOIC 1.6 mm, a 2.54 mm header 8.5 mm, a USB-C
 * receptacle 3.3 mm); a part none of the rules knows is sized from its footprint, lower for a surface-mount part than for one
 * with legs.
 */

/** What a block is made of, which is the colour the viewer gives it (`BODY_COLORS`). */
export const Body = {
  /** Black epoxy or plastic: chips, diodes, transistors, resistors' tops, headers, most connectors. */
  Black: 0,
  /** A ceramic capacitor's tan. */
  Ceramic: 1,
  /** Bright metal: shields, USB and card sockets, crystals, aluminium capacitors. */
  Metal: 2,
  /** Cream plastic: JST-style connectors. */
  Cream: 3,
  /** Dark grey: power inductors, ferrites. */
  Grey: 4,
  /** Blue: trimmers, relays. */
  Blue: 5,
  /** Green: screw terminals. */
  Green: 6,
  /** Milky white: LEDs. */
  Led: 7,
} as const
export type Body = (typeof Body)[keyof typeof Body]

/** The colour of each `Body`, in its order. */
export const BODY_COLORS = ["#1f1e23", "#c9a77c", "#b9bec5", "#e9e0c8", "#3b3b41", "#3768c8", "#2f8a4c", "#f1eee6"] as const

export interface PartBlockInput {
  /** The footprint's name, with or without its library (`Capacitor_SMD:C_0805_2012Metric`). */
  footprint: string
  /** The part's reference (`C12`). */
  ref: string
  /** The block's footprint on the board, mm: its courtyard less its margin. */
  width: number
  depth: number
  /** Whether any of its pads has a hole: a part with legs stands taller than one that sits on its pads. */
  throughHole: boolean
}

export interface PartBlock {
  /** Height above the board's surface, mm. */
  height: number
  body: Body
  /** Drawn as an upright cylinder (an aluminium capacitor, a round LED, a buzzer). */
  round?: true
}

/** Footprints that are no part at all: holes, marks and drawings. */
const NOT_A_PART = /mountinghole|mounting_hole|fiducial|testpoint|test_point|^tp_|logo|nettie|net_tie|solderjumper|solder_jumper|kibuzzard|symbol_|graphic|qr_?code|^label|castellat|edge_?connector_?pad|^pad_|^hole/i

/** KiCad's chip sizes (imperial code), with a resistor's height; a ceramic capacitor of the size stands taller. */
const CHIP_HEIGHT: Record<string, number> = { "01005": 0.15, "0201": 0.26, "0402": 0.35, "0603": 0.5, "0805": 0.6, "1008": 0.9, "1206": 0.65, "1210": 0.7, "1806": 1, "1812": 1, "2010": 0.65, "2220": 1.2, "2512": 0.65 }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** The letters a reference starts with, upper case (`LED`, `C`, `U`). */
const prefix = (ref: string) => (/^[A-Za-z]+/.exec(ref)?.[0] ?? "").toUpperCase()

/** A number named in the footprint after `key`, mm (`D5.0mm` → 5, `L10.0` → 10): the first one only. */
function sizeAfter(name: string, key: RegExp): number | null {
  const m = new RegExp(`${key.source}(\\d+(?:\\.\\d+)?)`, "i").exec(name)
  return m ? Number(m[1]) : null
}

/** The block a part is drawn as, or null for something that is no part (a hole, a fiducial, a logo, a solder jumper). */
export function partBlock({ footprint, ref, width, depth, throughHole }: PartBlockInput): PartBlock | null {
  const name = footprint.split(":").pop() ?? footprint
  const lib = footprint.includes(":") ? footprint.split(":")[0] : ""
  const f = name.toLowerCase()
  const p = prefix(ref)
  if (NOT_A_PART.test(name) || NOT_A_PART.test(lib) || width <= 0 || depth <= 0) return null
  const small = Math.min(width, depth)
  const block = (height: number, body: Body, round = false): PartBlock => ({ height: Math.round(height * 100) / 100, body, ...(round ? { round: true as const } : {}) })

  // Aluminium capacitors and other cans: as tall as the name says, else half again their diameter.
  if (/cp_elec|c_elec|cp_radial|c_radial|elko|electrolytic|cp_tantalum_.*radial/.test(f)) {
    const dia = sizeAfter(name, /_?D/) ?? small
    const len = sizeAfter(name, /x/) ?? sizeAfter(name, /_?L/)
    return block(clamp(len ?? dia * 1.5, 3, 30), Body.Metal, true)
  }
  if (/buzzer|piezo|speaker/.test(f)) return block(clamp(small * 0.6, 3, 10), Body.Black, true)
  // LEDs with legs: round, as tall as a 3 mm or 5 mm LED.
  if (/led_d(\d)|led.*(5mm|3mm|tht)|led_rgb_5mm/.test(f) && throughHole) {
    const dia = sizeAfter(name, /led_d/i) ?? (/3mm/.test(f) ? 3 : 5)
    return block(dia * 1.7, Body.Led, true)
  }

  // Chip parts by their size code.
  const chip = /(?:^|[_-])(01005|0201|0402|0603|0805|1008|1206|1210|1806|1812|2010|2220|2512)(?:[_-]|metric|$)/.exec(f)
  if (chip && !throughHole) {
    const h = CHIP_HEIGHT[chip[1]]
    if (/^c_|capacitor/.test(f) || (p === "C" && !/^r_|^l_|^d_|^led/.test(f))) return block(h * 1.6, Body.Ceramic)
    if (/^led|^d_.*led/.test(f) || p === "LED") return block(Math.max(0.6, h * 1.2), Body.Led)
    if (/^l_|inductor|ferrite|^fb/.test(f) || p === "L" || p === "FB") return block(h * 1.5, Body.Grey)
    return block(h, Body.Black)
  }

  // Packages.
  if (/^(dip|pdip|cdip)-?\d|_dip-?\d|dip-\d+_w/.test(f) || /^dip|^pdip/.test(f)) return block(/socket/.test(f) ? 7 : 4.5, Body.Black)
  if (/to-?220|to-?247|to-?3p/.test(f)) return block(/horizontal/.test(f) ? 4.5 : /247|3p/.test(f) ? 20 : 15.5, Body.Black)
  if (/to-?92/.test(f)) return block(5, Body.Black)
  if (/to-?263|d2pak/.test(f)) return block(4.4, Body.Black)
  if (/to-?252|dpak/.test(f)) return block(2.3, Body.Black)
  if (/sot-?223/.test(f)) return block(1.7, Body.Black)
  if (/sot-?89/.test(f)) return block(1.5, Body.Black)
  if (/sot-?23|sot-?323|sot-?363|sot-?563|sc-?70|sc-?88|tsot/.test(f)) return block(1.05, Body.Black)
  if (/(t|v|m|s)?ssop|tssop|msop|vssop|^tsop/.test(f)) return block(1.1, Body.Black)
  if (/soic|^so-\d|^sop|_sop|so-?8|so-?16|^so\d/.test(f)) return block(1.6, Body.Black)
  if (/qfn|dfn|son-|wson|vson|uson|lga|lfcsp|tdfn|udfn|vqfn|wqfn/.test(f)) return block(0.9, Body.Black)
  if (/lqfp|tqfp|qfp|plcc/.test(f)) return block(/plcc/.test(f) ? 3.5 : 1.5, Body.Black)
  if (/bga|wlcsp|csp/.test(f)) return block(/wlcsp|csp/.test(f) ? 0.6 : 1.3, Body.Black)
  if (/sod-?123|sod-?323|sod-?523|sod-?923/.test(f)) return block(1.1, Body.Black)
  if (/d_sma|d_smb|d_smc|do-?214|sma_|smb_|smc_/.test(f)) return block(2.3, Body.Black)
  if (/melf/.test(f)) return block(1.6, Body.Black, false)
  if (/do-?41|do-?35|do-?201|axial/.test(f)) return block(clamp(small * 0.9, 1.8, 6), /do-?35/.test(f) ? Body.Ceramic : Body.Black)

  // Crystals and oscillators.
  if (/hc-?49|hc49/.test(f)) return block(/smd|4h|_us/.test(f) ? 4 : 13.5, Body.Metal)
  if (/crystal|xtal|oscillator|^osc|tcxo/.test(f) || p === "Y" || p === "X") return block(throughHole ? 3.5 : 0.9, Body.Metal)

  // Connectors.
  if (/usb_c|usb-c|type-?c|typec/.test(f)) return block(3.3, Body.Metal)
  if (/usb_micro|micro.?usb|microusb|usb_mini|mini.?usb/.test(f)) return block(/mini/.test(f) ? 4 : 2.8, Body.Metal)
  if (/usb_a|usb-a/.test(f)) return block(7, Body.Metal)
  if (/usb_b|usb-b/.test(f)) return block(11, Body.Metal)
  if (/rj45|rj-45|8p8c|magjack|ethernet/.test(f)) return block(13.5, Body.Metal)
  if (/rj11|rj12|6p6c|6p4c/.test(f)) return block(11, Body.Black)
  if (/barrel|dc.?jack|jack_dc|dcjack|pj-?102|pj-?002/.test(f)) return block(11, Body.Black)
  if (/thonk|pj398|pj301|eurorack/.test(f)) return block(9, Body.Black)
  if (/jack_3\.5|audio.?jack|phone.?jack|jack_6\.35|stereo.?jack|pj-?3\d\d|sj-?\d/.test(f)) return block(5.5, Body.Black)
  if (/micro.?sd|microsd|sd.?card|sdcard|tf.?card|sim.?card|card.?holder/.test(f)) return block(1.9, Body.Metal)
  if (/hdmi|displayport|dvi/.test(f)) return block(6, Body.Metal)
  if (/d-?sub|dsub|db9|db25|de9/.test(f)) return block(12.5, Body.Metal)
  if (/sma_|_sma|u\.fl|ufl|ipex|mmcx|bnc|edge_sma|sma-|coaxial/.test(f)) return block(/bnc/.test(f) ? 14 : /u\.fl|ufl|ipex/.test(f) ? 1.3 : 7, Body.Metal)
  if (/terminalblock|terminal_block|screw_terminal|screwterminal|phoenix|kf128|kf301|dg301|wago/.test(f)) return block(10, Body.Green)
  if (/jst_ph|jst_xh|jst_sh|jst_gh|jst_zh|jst_eh|jst_pa|jst_vh|jst_nv|molex_pico|picoblade|molex_kk|molex_micro|jst/.test(f)) {
    const h = /_sh|_gh|_zh|pico/.test(f) ? 4.3 : /_ph|_pa/.test(f) ? 6 : /_vh|_kk/.test(f) ? 10 : 7
    return block(h, Body.Cream)
  }
  if (/fpc|ffc|zif/.test(f)) return block(2, Body.Black)
  if (/idc|box.?header|ribbon/.test(f)) return block(9, Body.Black)
  if (/pinheader|pin_header|pinsocket|pin_socket|header_\d|conn_\d+x\d+|^header|socketstrip|pinstrip/.test(f)) {
    const pitch = sizeAfter(name, /_P/) ?? 2.54
    return block(pitch < 1.6 ? 4.5 : pitch < 2.2 ? 6 : 8.5, Body.Black)
  }

  // Everything else that has a name to go by.
  if (/esp32|esp-?wroom|esp-?wrover|wroom|wrover|esp-?12|esp8266|nrf52.*module|module|bluetooth|lora|rfm9|sx127/.test(f) && small > 8) return block(3.2, Body.Metal)
  if (/raspberrypi_pico|rpi_pico|pico_?w?$|arduino|teensy|feather|xiao|wemos|d1_mini|nodemcu|blackpill|bluepill/.test(f)) return block(/pico|xiao/.test(f) ? 3 : 10, Body.Black)
  if (/relay/.test(f)) return block(15, Body.Blue)
  if (/3296|3386|3362|trimmer|trim_pot|potentiometer_bourns_33/.test(f)) return block(5, Body.Blue)
  if (/potentiometer|pot_|alpha_rv|alps_rk|rv\d+/.test(f)) return block(12, Body.Black)
  if (/encoder|ec11|ec12|pec11/.test(f)) return block(12, Body.Metal)
  if (/sw_push|pushbutton|push_button|tactile|tact|pts\d|evq|kmr|button|sw_spst|sw_tact|b3f|b3u|tl3/.test(f)) return block(throughHole ? 5 : 1.8, Body.Black)
  if (/sw_slide|slide|toggle|dip.?switch|sw_dip/.test(f)) return block(throughHole ? 6 : 2.5, Body.Black)
  if (/mx|cherry|kailh|choc|alps|gateron|hotswap|switch/.test(f) && small > 10) return block(/choc/.test(f) ? 5 : 11.6, Body.Black)
  if (/oled|lcd|display|epaper|e-paper|eink|e-ink|tft/.test(f)) return block(3.5, Body.Black)
  if (/battery|cr2032|cr1220|cr2025|18650|coin|bat_|bat-|keystone_10/.test(f)) return block(/18650|aa|aaa/.test(f) ? 20 : 4, Body.Metal)
  if (/heatsink|heat_sink/.test(f)) return block(10, Body.Metal)
  if (/fuse|polyfuse|ptc/.test(f)) return block(throughHole ? 7 : 1.2, Body.Black)
  if (/inductor|choke|^l_|we-?pd|ihlp|cd54|nrs\d|sdr\d|vlf|ferrite/.test(f) || p === "L" || p === "FB") return block(throughHole ? clamp(small * 0.8, 3, 15) : clamp(small * 0.45, 1, 6), Body.Grey)
  if (/^led|led_/.test(f) || p === "LED") return block(throughHole ? 8.6 : 0.8, Body.Led)
  if (/^c_|capacitor/.test(f) && throughHole) return block(clamp(small * 1.2, 4, 12), Body.Ceramic)
  if (/^r_|resistor/.test(f) && throughHole) return block(2.5, Body.Ceramic)
  if (p === "J" || p === "P" || p === "CN" || p === "CON" || p === "X" || /conn/.test(f)) return block(throughHole ? 8.5 : 3, Body.Black)

  // Nothing to go by: sized from the footprint, a part with legs standing taller.
  return throughHole ? block(clamp(small * 0.6 + 1.5, 2.5, 12), Body.Black) : block(clamp(small * 0.22 + 0.45, 0.5, 3), Body.Black)
}
