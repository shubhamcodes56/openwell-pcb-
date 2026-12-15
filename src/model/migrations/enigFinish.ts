// The step from version 8 to 9 (see `projectFile.ts`): a board's finish, when it has none, is lead-free HASL rather than ENIG. Until
// November 2026 a board with no finish was ENIG: its fabrication notes said so, the Export dialog priced it so, and the 3D view drew gold
// pads. This step writes that ENIG down on every board saved before, once, so a project made then keeps the finish it was shown and
// exported with, and only a board made since starts on lead-free HASL.

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

export function enigFinish(project: Json): Json {
  const board = project.board
  if (!isObject(board) || board.finish !== undefined) return project
  return { ...project, board: { ...board, finish: "enig" } }
}
