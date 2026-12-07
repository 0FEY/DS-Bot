// The DSH plugin's side of the transcript tail. Never imported by the desktop app.
import { createElement as h, useCallback } from 'react'
import { ToolApprovalCard } from './approval-card.js'
import { approvalCallKey } from './approval-match.js'
import { SessionQueueTail } from './queue-card.js'
import { QuestionCard } from './questions.js'
import { IntoTranscript, RequestTail } from './transcript-tail.js'

// A blank Session has no transcript yet. Its cards go on the empty page itself, before
// the composer's seat, so they scroll with the page and are never part of the input.
function blankPage(anchor, current) {
  const seat = anchor?.closest?.('[data-composer-seat]')
  if (!seat?.parentNode) return null
  const page = current ?? document.createElement('div')
  page.className = 'bt-tail-blank'
  // Several tails can wait here at once: any place in their run before the seat will do,
  // or each would keep moving the others (and be woken by their moves).
  let next = page.nextSibling
  while (next?.className === 'bt-tail-blank') next = next.nextSibling
  if (next !== seat) seat.parentNode.insertBefore(page, seat)
  return page
}

// DSH puts a blocking question or an approval in the composer's place. Their cards belong
// to the chat, so a takeover draws nothing there and the input stays (styles-dsh.js).
const takeover = card => h('div', { className: 'bt-takeover' }, card === null ? null : h(IntoTranscript, { blankPage }, card))

export function PluginTail(props) {
  return h(IntoTranscript, { blankPage },
    h(RequestTail, props),
    h(SessionQueueTail, props))
}

export function TranscriptQuestion(props) {
  return takeover(h(QuestionCard, props))
}

// The approval card is the one drawn under its tool call. When no call on screen has one,
// this card stands at the end of the chat and answers DSH's request itself.
export function TranscriptApproval({ matched, sessionId, useCards, resolveReason }) {
  // Only the card of this very call stands in; any doubt draws the card here too
  const drawn = useCards?.(map => Boolean(matched.callId) && (map?.[sessionId]?.[approvalCallKey(matched.callId)] ?? 0) > 0) ?? false
  const answerApproval = useCallback((_id, choice) => matched.answer(choice === 'allow' ? 'allowed-once' : 'rejected'), [matched])
  if (drawn) return takeover(null)
  const reason = matched.displayReason === undefined ? matched.reason : resolveReason?.(matched.displayReason)
  return takeover(h('div', { key: matched.key, className: 'bt-q-inline' }, h(ToolApprovalCard, {
    approval: { id: matched.key, toolName: matched.toolName, reason: reason ?? matched.reason, answerable: matched.answerable !== false },
    actions: { answerApproval },
    shortcuts: true,
  })))
}
