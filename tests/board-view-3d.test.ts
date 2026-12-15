import { describe, expect, it } from "vitest"
import { BOARD_VIEW_3D_VERSION, Body, boardView3dData, boardXraySvg, isBoardView3D, partBlock } from "../src/boardView3d"
import { blockOnBoard } from "../src/boardView3d/format"
import { computeConnectivity } from "../src/model/connectivity"
import { EXAMPLES } from "../src/model/examples"
import { rectPath } from "../src/model/outlineOps"
import { boardPreviewSvg, previewFills } from "../src/pages/boardPreviewSvg"
import { onBoard } from "../src/model/partFlags"
import { resolvedComponents } from "../src/model/ruleAreas"
import type { Project } from "../src/model/types"

// The public board pages' extra views (Board catalog): the X-ray picture and the 3D view's file, made from a board's project.

const block = (footprint: string, ref: string, width = 2, depth = 1.2, throughHole = false) => partBlock({ footprint, ref, width, depth, throughHole })
const viewBox = (svg: string) => /viewBox="([^"]+)"/.exec(svg)?.[1]

describe("partBlock", () => {
  it("gives the usual heights of common packages", () => {
    expect(block("Resistor_SMD:R_0805_2012Metric", "R3")).toEqual({ height: 0.6, body: Body.Black })
    expect(block("Capacitor_SMD:C_0805_2012Metric", "C1")).toEqual({ height: 0.96, body: Body.Ceramic })
    expect(block("Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", "U1", 4, 5)?.height).toBe(1.6)
    expect(block("Package_DFN_QFN:QFN-32-1EP_5x5mm_P0.5mm", "U2", 5.5, 5.5)?.height).toBe(0.9)
    expect(block("Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12", "J1", 9, 7)).toEqual({ height: 3.3, body: Body.Metal })
    expect(block("Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical", "J2", 2.5, 10, true)?.height).toBe(8.5)
    expect(block("Connector_PinHeader_1.27mm:PinHeader_1x04_P1.27mm_Vertical", "J3", 1.3, 5, true)?.height).toBe(4.5)
    expect(block("Connector_JST:JST_PH_B2B-PH-K_1x02_P2.00mm_Vertical", "J4", 6, 4.5, true)?.body).toBe(Body.Cream)
  })

  it("draws an aluminium capacitor as a can as tall as its name says", () => {
    expect(block("Capacitor_SMD:CP_Elec_6.3x7.7", "C9", 6.6, 6.6)).toEqual({ height: 7.7, body: Body.Metal, round: true })
    expect(block("Capacitor_THT:CP_Radial_D8.0mm_P3.50mm", "C10", 8.5, 8.5, true)).toEqual({ height: 12, body: Body.Metal, round: true })
  })

  it("leaves out what is no part: holes, fiducials, logos, test points, solder jumpers", () => {
    for (const fp of ["MountingHole:MountingHole_3.2mm_M3", "Fiducial:Fiducial_1mm_Mask2mm", "TestPoint:TestPoint_Pad_D1.0mm", "Symbol:OSHW-Logo_7.5x8mm_SilkScreen", "Jumper:SolderJumper-2_P1.3mm_Open_Pad1.0x1.5mm", "NetTie:NetTie-2_SMD_Pad0.5mm"]) {
      expect(block(fp, "X1"), fp).toBeNull()
    }
    expect(block("Resistor_SMD:R_0805_2012Metric", "R1", 0, 1)).toBeNull()
  })

  it("sizes a part none of its rules knows from its footprint, one with legs taller", () => {
    const smd = block("MyLib:WEIRD_THING", "U9", 3, 3)!
    const tht = block("MyLib:WEIRD_THING", "U9", 3, 3, true)!
    expect(smd.height).toBeGreaterThanOrEqual(0.5)
    expect(smd.height).toBeLessThanOrEqual(3)
    expect(tht.height).toBeGreaterThan(smd.height)
  })
})

describe("boardView3dData", () => {
  it("makes a file a viewer can read for every example, small, with a block for each part that is one", () => {
    for (const { id, project: p } of EXAMPLES) {
      const d = boardView3dData(p)
      expect(isBoardView3D(JSON.parse(JSON.stringify(d))), id).toBe(true)
      expect(d.v).toBe(BOARD_VIEW_3D_VERSION)
      const b = p.board
      expect(d.box[0]).toBeCloseTo(b.x - b.width / 2, 1)
      expect(d.box[3]).toBeCloseTo(b.y + b.height / 2, 1)
      expect(d.margin).toBeCloseTo(Math.max(b.width, b.height) * 0.06, 1)
      expect(d.shapes.length, id).toBeGreaterThan(0)
      expect(d.shapes[0].outer.length).toBeGreaterThanOrEqual(8)
      const placed = resolvedComponents(p).filter((c) => c.pcb.placed && onBoard(c)).length
      expect(d.parts.length, id).toBeLessThanOrEqual(placed)
      if (placed) expect(d.parts.length, id).toBeGreaterThan(0)
      for (const part of d.parts) {
        const [x, y, w, depth, , h, side] = part
        expect(x).toBeGreaterThanOrEqual(d.box[0] - 50)
        expect(y).toBeLessThanOrEqual(d.box[3] + 50)
        expect(w).toBeGreaterThan(0)
        expect(depth).toBeGreaterThan(0)
        expect(h).toBeGreaterThan(0)
        expect([0, 1]).toContain(side)
      }
      expect(JSON.stringify(d).length, id).toBeLessThan(200_000)
    }
  })

  it("cuts the board's mounting holes, and a cutout of its outline, out of its shape", () => {
    const p = EXAMPLES[0].project
    const bare: Project = { ...p, board: { ...p.board, mountingHoles: null } }
    const holes: Project = { ...p, board: { ...p.board, mountingHoles: { drill: 3.2, diameter: 6, inset: 4 } } }
    expect(boardView3dData(holes).shapes[0].holes.length).toBe(boardView3dData(bare).shapes[0].holes.length + 4)
    const b = p.board
    const cutout = rectPath({ x: b.x, y: b.y, width: Math.min(4, b.width / 4), height: Math.min(4, b.height / 4), cornerRadius: 0 })
    const outlined: Project = { ...bare, board: { ...bare.board, cornerRadius: 0, outline: { paths: [rectPath({ ...b, cornerRadius: 0 }), cutout] } } }
    const d = boardView3dData(outlined)
    expect(d.shapes).toHaveLength(1)
    expect(d.shapes[0].holes).toHaveLength(boardView3dData(bare).shapes[0].holes.length + 1)
  })

  it("refuses a file of another version or shape", () => {
    const d = boardView3dData(EXAMPLES[0].project)
    expect(isBoardView3D({ ...d, v: 2 })).toBe(false)
    expect(isBoardView3D({ ...d, parts: [[1, 2, 3]] })).toBe(false)
    expect(isBoardView3D({ ...d, box: [0, 0, 1] })).toBe(false)
    expect(isBoardView3D(null)).toBe(false)
  })
})

describe("blockOnBoard", () => {
  const box: [number, number, number, number] = [0, 0, 50, 30]
  it("cuts a block that reaches far off the board back to just past its edge", () => {
    // A module on the left edge whose courtyard takes in its antenna keepout, 15 mm off the board.
    expect(blockOnBoard([0, 15, 30, 16, 0, 3.2, 1, 2, 0], box)).toEqual([6.5, 15, 17, 16, 0, 3.2, 1, 2, 0])
    // The same turned a quarter: its width runs along y.
    expect(blockOnBoard([25, -10, 30, 6, 90, 1, 0, 0, 0], box)).toEqual([25, 1.5, 7, 6, 90, 1, 0, 0, 0])
  })
  it("leaves a block on the board, one at an angle, and drops one wholly off it", () => {
    expect(blockOnBoard([10, 10, 4, 2, 0, 1, 0, 0, 0], box)).toEqual([10, 10, 4, 2, 0, 1, 0, 0, 0])
    expect(blockOnBoard([0, 0, 30, 30, 45, 1, 0, 0, 0], box)).toEqual([0, 0, 30, 30, 45, 1, 0, 0, 0])
    expect(blockOnBoard([-20, 10, 4, 4, 0, 1, 0, 0, 0], box)).toBeNull()
  })
})

describe("boardXraySvg", () => {
  it("is framed exactly as the finished picture, so the two line up", () => {
    for (const { id, project: p } of EXAMPLES) {
      const fills = previewFills(p, computeConnectivity(p))
      const xray = boardXraySvg(p, fills, 512)
      expect(viewBox(xray), id).toBe(viewBox(boardPreviewSvg(p, fills)))
      expect(xray.endsWith("</svg>")).toBe(true)
      expect(xray).not.toMatch(/NaN|undefined/)
    }
  })

  it("draws every copper layer's traces in its colour, and no silkscreen", () => {
    const p = EXAMPLES.find((e) => e.project.traces.some((t) => t.layer === "bottom") && e.project.traces.some((t) => t.layer === "top"))?.project
    if (!p) return
    const xray = boardXraySvg(p, [], 512)
    expect(xray).toContain('stroke="#ff3b3b"')
    expect(xray).toContain('stroke="#4a5bff"')
    expect(xray).not.toContain("#45ecff")
  })
})
