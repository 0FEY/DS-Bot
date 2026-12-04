// Desktop-only light stand-in for side-layout-ui.js: keeps panelLayoutOf
// synchronous so the shell and sidebar can size the frame without loading the
// settings/menu UI (icons, Segmented, SideLayoutCard).
import { effectiveSideLayout } from '../../../../ds-bot/src/shared/side-layout.js'

export function panelLayoutOf(roster, id, view) {
  if (view === 'workspace') return 'docked'
  return effectiveSideLayout(roster?.byId?.[id] ?? roster?.roomsById?.[id])
}
