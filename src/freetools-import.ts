// A narrower subpath than `./freetools`, for a Worker that only needs to import a design:
// `runImport` and its protocol, none of the view/check/export functions. Measured, not a guess: a
// Worker built from the full `freetools` barrel (which also reaches `pcbSvg`/`kicadFiles`'s store
// coupling) never evaluates its top-level code at all under Turbopack's dev worker bundling, while
// the same Worker built from this narrower entry runs in under a second. Main-thread code (the
// workbench component itself, not a Worker) has no such restriction and imports `./freetools` as a
// whole; only a Worker's own entry point needs to stay on this narrow path.
export { runImport, type EngineOptions } from "./kicadImport/engine"
export type { InputEntry, ImportOutcome, Phase, StartRequest, WorkerEvent } from "./kicadImport/protocol"
