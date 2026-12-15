// `@cherryblossom/editor/board-view-3d`: what the public board pages' 3D view is made from, worked out once per board when the
// catalog is built (`boardView3dData`, run over the board corpus by `tests/corpus/catalog-views.test.ts`), and the check a page
// makes of a file it read back. Plain model code: no store, no React, no three.js (that is `./board-view-3d/viewer`).
export { BOARD_VIEW_3D_VERSION, boardView3dData, isBoardView3D, type BoardView3D } from "./boardView3d/data"
export { BODY_COLORS, Body, partBlock, type PartBlock, type PartBlockInput } from "./boardView3d/bodies"
export { boardXraySvg, XRAY_POUR_OPACITY } from "./pages/boardXraySvg"
