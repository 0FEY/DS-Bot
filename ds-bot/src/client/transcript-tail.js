// The ONE place for what waits on the user and is not drawn at its tool call: the end of
// the transcript, scrolling with it. Nothing goes above the composer.
//
// A new request card is added to RequestTail, in Deep View; both the desktop app and the
// DSH plugin then show it. Status and progress belong in the island, not here.
import { createElement as h, Fragment, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { memo } from './memo.js'
import { BtwDock } from './btw.js'
import { AppAccessDock, ComputerHandoffDock } from './computer.js'
import { ConnectorDock, MailDock } from './connectors.js'
import { wrapCellBoundary } from './error-boundary.js'
import { HandoffDock } from './handoff-card.js'
import { LearningDock } from './learning-card.js'
import { ModelChoiceDock } from './model-menu.js'
import { QuestionDock } from './questions.js'
import { SecretDock } from './secret-card.js'
import { WidgetDock } from './widget-cell.js'
import { WorkPauseDock } from './work-pause-card.js'

const ModelChoice = memo(ModelChoiceDock)
const Question = memo(QuestionDock)
const View = memo(WidgetDock)
const Secret = memo(SecretDock)
const Connector = memo(ConnectorDock)
const Mail = memo(MailDock)
const WorkPause = memo(WorkPauseDock)
const Handoff = memo(HandoffDock)
const ComputerHandoff = memo(ComputerHandoffDock)
const AppAccess = memo(AppAccessDock)
const Btw = memo(BtwDock)
const Learning = memo(LearningDock)

export function TranscriptTail({ children }) {
  return h('div', { className: 'bt-tail', 'data-bt-tail': '' }, children)
}

// `children` are the entries only one form has (the app's approvals and Classic cards).
export function RequestTail({ sessionId, useRoster, useCards, useHeldCards, useWork, useComputer, useBrowserHolds, useBrowserTabs, useBrowserPages, actions, children = null }) {
  const isRoom = useRoster(value => Boolean(value.roomsById?.[sessionId]))
  const turns = typeof actions.turnFacts === 'function' && typeof actions.watchTurns === 'function'
  // One card that cannot draw must not take the others with it.
  const entry = (name, node) => wrapCellBoundary(node, { key: name, name, resetKey: `${sessionId}:${name}`, actions })
  const card = { sessionId, useRoster, useCards, useHeldCards, actions }
  return h(Fragment, null,
    entry('model-choice', h(ModelChoice, { sessionId, useRoster, actions })),
    entry('ask_user', h(Question, card)),
    isRoom ? null : h(Fragment, { key: 'own' },
      entry('show_view', h(View, card)),
      entry('request_secret', h(Secret, card)),
      entry('request_connector', h(Connector, card)),
      entry('mail_send', h(Mail, card)),
      entry('work-pause', h(WorkPause, { sessionId, useRoster, useWork, actions })),
      entry('browser_handoff', h(Handoff, { ...card, useBrowserHolds, useBrowserTabs, useBrowserPages })),
      entry('computer_handoff', h(ComputerHandoff, { ...card, useComputer })),
      entry('app-access', h(AppAccess, { ...card, useComputer }))),
    children,
    !isRoom && turns ? h(Fragment, { key: 'turns' },
      entry('btw', h(Btw, { sessionId, useRoster, actions })),
      entry('learning', h(Learning, { sessionId, useRoster, actions }))) : null)
}

const flowNear = anchor => anchor?.closest?.('[data-bt-center]')?.querySelector('[data-bt-flow]')
  ?? document.querySelector('[data-bt-flow]')

// The DSH plugin only has slots around the composer, so what belongs to the transcript is
// moved to its end from there. A Session with no transcript yet has no end to move to;
// its cards draw in place, on the blank page.
export function IntoTranscript({ children }) {
  const anchor = useRef(null)
  const [host, setHost] = useState(null)
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return undefined
    let frame = 0
    let current = null
    const find = () => {
      frame = 0
      current = flowNear(anchor.current)
      setHost(current)
    }
    // Streaming mutates the transcript constantly: look again only once the end is gone.
    const observer = new MutationObserver(() => {
      if (current?.isConnected || frame) return
      frame = requestAnimationFrame(find)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    find()
    return () => { cancelAnimationFrame(frame); observer.disconnect() }
  }, [])
  const tail = h(TranscriptTail, null, children)
  return h('div', { ref: anchor, className: 'bt-tail-anchor' }, host ? createPortal(tail, host) : tail)
}
