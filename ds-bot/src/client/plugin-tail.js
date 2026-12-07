// The DSH plugin's side of the transcript tail. Never imported by the desktop app.
import { createElement as h } from 'react'
import { SessionQueueTail } from './queue-card.js'
import { QuestionCard } from './questions.js'
import { IntoTranscript, RequestTail } from './transcript-tail.js'

export function PluginTail(props) {
  return h(IntoTranscript, null,
    h(RequestTail, props),
    h(SessionQueueTail, props))
}

// DSH's blocking question takes the composer's place; its card still belongs to the chat.
export function TranscriptQuestion(props) {
  return h(IntoTranscript, null, h(QuestionCard, props))
}
