import { createElement as h } from 'react'
import { RunModeConfirmation, useLocalAgents } from './run-mode-confirmation.js'
import { isLocalRoute } from './agent-route-ref.js'
import { t } from './i18n.js'
import { Dialog } from './ui/dialog.js'

export function ChatModelConfirmation({ bot, roster, choice, label, busy, leaving, onConfirm, onCancel }) {
  const local = isLocalRoute(choice.ref)
  const { agents, known } = useLocalAgents(local)
  return h(Dialog, {
    label: t('Change what {name} runs on?', { name: bot.name }),
    portal: true,
    leaving,
    focusTrap: true,
    onClose: busy ? null : onCancel,
  }, h(RunModeConfirmation, {
    bot, roster, target: choice.ref, label,
    agent: agents.find(agent => agent.route === choice.provider),
    disabled: busy || leaving || (local && !known),
    onConfirm,
    onCancel: busy ? null : onCancel,
  }))
}
