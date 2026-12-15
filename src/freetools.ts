// `@cherryblossom/editor/freetools`: the pure functions behind the website's free, no-login tool
// pages (`/tools/*`). These run entirely in a visitor's own browser, in a Web Worker the website
// wraps them in: nothing here reads a store, a project id or
// an account, and nothing here sends the visitor's file anywhere. A board never leaves the machine
// it was dropped on until the visitor chooses to export or order it.
//
// Kept deliberately separate from the hosted app's MCP server (the server's tool graph) and from the
// package's main entry (the signed-in editor's React shell): `tests/freetools-safe.test.ts` walks
// this file's import graph and fails if it pulls in `ai/tools.ts`, a zustand store, or `editor/`
// (the live editor's panels and 3D scene).
//
// STEP 3D export isn't here yet: it needs a `ModelReader` (`export/placedModels.ts`) that fetches a
// part's 3D model bytes without an open project's model-file store behind it; add it once that
// exists.

export { importKicadProject, type KicadProjectResult, type ProjectFile, type ProjectImportOptions } from "./model/kicad/project/import"
export { convertAltium } from "./model/altium"
export { convertEagle } from "./model/eagle"
export { ForeignReadError, type ConvertedDesign, type ForeignFile, type ForeignInput, type ForeignNote } from "./model/foreign/types"
export { projectFromCircuitJson, type CircuitJsonImport, type CircuitJsonImportOptions } from "./model/circuitJsonImport"

// The whole upload pipeline the signed-in dashboard's Import menu uses — pick the board among what
// was dropped, detect KiCad/Altium/EAGLE, convert and import it — as one call: `runImport` posts the
// same `WorkerEvent`s a page's own Worker would, so the website's worker file is a direct copy of
// `kicadImport/worker.ts` pointed at this export instead. A free tool page never re-implements format
// detection or the choose-a-board flow; it drives this.
export { runImport, type EngineOptions } from "./kicadImport/engine"
export type { InputEntry, ImportOutcome, Phase, StartRequest, WorkerEvent } from "./kicadImport/protocol"
export { PHASE_LABELS } from "./kicadImport/protocol"
export { ACCEPTED_EXTENSIONS } from "./kicadImport/formats"
export { MAX_FILE_BYTES, MAX_ZIP_ENTRIES, type BoardChoice } from "./kicadImport/pick"

// A project's custom parts (anything the KiCad/Altium/EAGLE import generates, as opposed to a
// built-in catalog part) resolve through `findPart` only once registered — a side effect
// `importKicadProject` runs inside whichever JS realm called it. The import Worker's realm is not
// this one: call this once on the project `runImport` hands back, before view/check/bom/export touch
// it, or every one of them silently sees an empty registry (a project with real components and an
// empty BOM, not an error). The same applies again in a routing Worker; see `freetools-route.ts`.
export { registerProjectParts } from "./model/customParts"

export { computeConnectivity, type SchematicConnectivity } from "./model/connectivity"
export { analyzePcb, type PcbAnalysis } from "./model/pcb"
export { runErc, type ErcFinding } from "./model/erc"
export { partFindings, type PartFinding } from "./model/partChecks"

export { autoroute, type AutorouteOptions, type AutorouteResult } from "./model/autoroute"

export { kicadFiles, type KicadExport, type KicadExportOptions } from "./export/kicad"
export { altiumFiles, type AltiumExport, type AltiumExportOptions } from "./export/altium"
export { circuitJsonFile } from "./export/circuitJson"
export { bomCsv } from "./export/bom"
export { pnpCsv } from "./export/pnp"
export { gerberLayers, type GerberLayerName } from "./export/gerber"
export { excellonDrill } from "./export/excellon"
export { buildFabricationFiles } from "./export/bundle"

export type { Project } from "./model/types"

// The same SVG renderers the `look` MCP tool rasterizes server-side (`ai/vision/pcbSvg.ts`,
// `schematicSvg.ts`) — reused here as plain SVG markup instead, since a browser draws that natively
// and a free tool page needs no PNG rasterization (no resvg, no AI vision token budget). `frame`
// with an empty `FrameRequest` is "the whole board" or "the whole sheet"; a real selection or region
// is the look tool's own job, not a one-shot viewer's.
export { frame, matchAspect, type FrameRequest, type ViewKind } from "./ai/vision/framing"
export { fitSize, type LookDetail, type PixelSize } from "./ai/vision/limits"
export { describePcb, describeSchematic, measurePcb, measureSchematic, type PcbMeasure, type SchematicMeasure } from "./ai/vision/measure"
export { DEFAULT_PCB_EXTRAS, PCB_EXTRAS, pcbSvg, type PcbExtra, type PcbSide } from "./ai/vision/pcbSvg"
export { schematicSvg } from "./ai/vision/schematicSvg"
