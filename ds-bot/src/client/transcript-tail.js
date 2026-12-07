// The ONE place for what waits on the user and is not drawn at its tool call: the end of
// the transcript, scrolling with it. Nothing goes above the composer.
//
// A new request card is added to RequestTail, in Deep View; both the desktop app and the
// DSH plugin then show it. Status and progress belong in the island, not here.
import { createElement as h, Fragment, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { memo } from './memo.js'
import { BtwTail } from './btw.js'
import { AppAccessTail, ComputerHandoffTail } from './computer.js'
import { ConnectorTail, MailTail } from './connectors.js'
import { wrapCellBoundary } from './error-boundary.js'
import { HandoffTail } from './handoff-card.js'
import { LearningTail } from './learning-card.js'
import { ModelChoiceTail } from './model-menu.js'
import { QuestionTail } from './questions.js'
import { SecretTail } from './secret-card.js'
import { WidgetTail } from './widget-cell.js'
import { WorkPauseTail } from './work-pause-card.js'

const ModelChoice = memo(ModelChoiceTail)
const Question = memo(QuestionTail)
const View = memo(WidgetTail)
const Secret = memo(SecretTail)
const Connector = memo(ConnectorTail)
const Mail = memo(MailTail)
const WorkPause = memo(WorkPauseTail)
const Handoff = memo(HandoffTail)
const ComputerHandoff = memo(ComputerHandoffTail)
const AppAccess = memo(AppAccessTail)
const Btw = memo(BtwTail)
const Learning = memo(LearningTail)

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

// A blank Session has no transcript yet. Its cards go on the empty page itself, before
// the composer's seat, so they scroll with the page and are never part of the input.
function blankPage(anchor, current) {
  const seat = anchor?.closest?.('[data-composer-seat]')
  if (!seat?.parentNode) return null
  const page = current ?? document.createElement('div')
  page.className = 'bt-tail-blank'
  if (page.nextSibling !== seat) seat.parentNode.insertBefore(page, seat)
  return page
}

// The DSH plugin only has slots around the composer, so what belongs to the transcript is
// moved to its end from there.
export function IntoTranscript({ children }) {
  const anchor = useRef(null)
  const [host, setHost] = useState(null)
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return undefined
    let frame = 0
    let flow = null
    let blank = null
    const find = () => {
      frame = 0
      flow = flowNear(anchor.current)
      if (flow) { blank?.remove(); blank = null }
      else blank = blankPage(anchor.current, blank)
      setHost(flow ?? blank)
    }
    // Streaming mutates the transcript constantly: look again only once its end is gone.
    const observer = new MutationObserver(() => {
      if (flow?.isConnected || frame) return
      frame = requestAnimationFrame(find)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    find()
    return () => { cancelAnimationFrame(frame); observer.disconnect(); blank?.remove() }
  }, [])
  const tail = h(TranscriptTail, null, children)
  return h('div', { ref: anchor, className: 'bt-tail-anchor' }, host ? createPortal(tail, host) : tail)
}
