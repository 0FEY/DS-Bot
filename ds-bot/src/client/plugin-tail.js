// The DSH plugin's side of the transcript tail. Never imported by the desktop app.
import { createElement as h } from 'react'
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
  if (page.nextSibling !== seat) seat.parentNode.insertBefore(page, seat)
  return page
}

export function PluginTail(props) {
  return h(IntoTranscript, { blankPage },
    h(RequestTail, props),
    h(SessionQueueTail, props))
}

// DSH's blocking question takes the composer's place; its card still belongs to the chat.
export function TranscriptQuestion(props) {
  return h(IntoTranscript, { blankPage }, h(QuestionCard, props))
}
