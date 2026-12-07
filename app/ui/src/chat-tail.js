// The desktop app's end of the transcript: DS Bot's shared request cards plus what only
// the app has (foreground tool approvals, Classic questions and plans, queued sends).
import { createElement as h, memo } from 'react'
import { RequestTail, TranscriptTail } from '../../../ds-bot/src/client/transcript-tail.js'
import { ApprovalDock } from './approval-dock.js'
import { ClassicPlanReviewDock, ClassicQuestionDock } from './classic-questions.js'
import { CardErrorBoundary } from './error-boundary.js'
import { DesktopQueueDock } from './queue-dock.js'

const NO_HOOK = () => undefined
const NO_WORK_HOOK = selector => selector({ bots: {}, rooms: {}, approvals: [] })
const NO_LIST_HOOK = selector => selector([])
const NO_OBJ_HOOK = selector => selector({})

const Approval = memo(ApprovalDock)
const ClassicPlan = memo(ClassicPlanReviewDock)
const ClassicQuestion = memo(ClassicQuestionDock)
const Queue = memo(DesktopQueueDock)

export const ChatTail = memo(function ChatTail({
  activeSessionId,
  composerSessionId,
  botId,
  isRoom,
  isClassic,
  readOnly,
  viewingSubagent,
  dmWriting,
  pendingQueue,
  onWithdraw,
  actions,
  hooks,
}) {
  const useWork = hooks.useWork ?? NO_WORK_HOOK
  const useUserQuestions = hooks.useUserQuestions ?? NO_LIST_HOOK
  const useSessionQueues = hooks.useSessionQueues ?? NO_OBJ_HOOK
  const subagentReadOnly = Boolean(viewingSubagent && viewingSubagent.mode !== 'continuable')
  const sessionRunning = (hooks.useSessionStatus ?? NO_HOOK)(map => map.get(composerSessionId)?.running === true)
  const running = sessionRunning || (!isRoom && dmWriting)

  const entry = (name, element) => h(CardErrorBoundary, { key: name, name: `tail:${name}`, resetKey: composerSessionId, actions }, element)
  const approval = subagentSessionId => entry('approval', h(Approval, { botId, sessionId: activeSessionId, subagentSessionId, useWork, actions, readOnly }))
  const requests = viewingSubagent
    ? (!isRoom && isClassic ? approval(viewingSubagent.sessionId ?? null) : null)
    : h(RequestTail, {
      sessionId: activeSessionId,
      useRoster: hooks.useRoster,
      useCards: hooks.useCards ?? NO_OBJ_HOOK,
      useHeldCards: hooks.useHeldCards ?? NO_OBJ_HOOK,
      useWork,
      useComputer: hooks.useComputer ?? NO_OBJ_HOOK,
      useBrowserHolds: hooks.useBrowserHolds ?? NO_OBJ_HOOK,
      useBrowserTabs: hooks.useBrowserTabs ?? NO_OBJ_HOOK,
      useBrowserPages: hooks.useBrowserPages ?? NO_OBJ_HOOK,
      actions,
    }, isRoom ? null : [
      approval(null),
      entry('classic-plan', h(ClassicPlan, { sessionId: activeSessionId, useUserQuestions, useRoster: hooks.useRoster, actions, readOnly })),
      entry('classic-question', h(ClassicQuestion, { sessionId: activeSessionId, useUserQuestions, useRoster: hooks.useRoster, useConnection: hooks.useConnection, actions, readOnly })),
    ])

  return h(TranscriptTail, null,
    requests,
    subagentReadOnly ? null : entry('queue', h(Queue, {
      sessionId: composerSessionId,
      running,
      readOnly,
      useSessionQueues,
      pendingQueue,
      actions,
      classic: isClassic,
      onWithdraw,
    })))
})
