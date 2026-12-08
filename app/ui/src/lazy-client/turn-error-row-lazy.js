// Desktop-only lazy wrapper for turn-error-row.js: defers FailureCell and turn-error copy
// until a transcript actually renders a failed turn, isolated in a compact boundary with Retry.
import { createCompactLazy } from './compact-lazy.js'

export const TurnErrorRow = createCompactLazy({
  name: 'turn-error',
  load: () => import('../turn-error-row.js'),
  chunkPattern: /\/turn-error-row(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.TurnErrorRow,
})
