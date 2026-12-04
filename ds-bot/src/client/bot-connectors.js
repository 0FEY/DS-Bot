// Kept apart from connectors.js so the Bot settings form can show it without loading
// the connector pages (widget cells, primitives) into the lazily loaded Settings shell.
import { createElement as h } from 'react'
import { SwitchRow } from './ui/controls.js'
import { t } from './i18n.js'

// Bot details → Connectors: one switch per connected connector (default on).
// With `Card`, the rows sit in a Bot settings card instead of a drawer section.
export function BotConnectors({ bot, roster, actions, run, Card, disabled = false }) {
  const data = roster?.connectors
  const list = (data?.connectors ?? []).filter(c => c.state === 'ready')
  const mailOn = (data?.mail?.accounts ?? []).length > 0
  if (list.length === 0 && !mailOn) return null
  const rows = [...list, ...(mailOn ? [{ id: 'mail', name: t('Mailbox'), offFor: (data.mail?.offFor ?? []) }] : [])]
  const switches = rows.map((connector) => {
    const off = (connector.offFor ?? []).includes(bot.id)
    return h(SwitchRow, { key: connector.id, label: connector.name, on: !off, disabled, onChange: (checked) => {
      if (disabled) return
      const next = checked ? (connector.offFor ?? []).filter(id => id !== bot.id) : [...(connector.offFor ?? []), bot.id]
      void run(actions.connectorSet(connector.id, { offFor: next }))
    } })
  })
  if (Card) return h(Card, { title: t('Connectors') }, switches)
  return h('div', { className: 'bt-drawer-model' },
    h('div', { key: 't', className: 'bt-section-title' }, t('Connectors')),
    switches)
}
