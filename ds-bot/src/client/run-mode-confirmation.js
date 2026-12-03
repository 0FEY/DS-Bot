import { createElement as h, useEffect, useState } from 'react'
import { call } from './api.js'
import { runModeNotes } from './run-mode-notes.js'
import { t } from './i18n.js'

// The CLIs found on this machine and the custom agents, read when the list is about to show.
export function useLocalAgents(wanted) {
  const [view, setView] = useState(null)
  const [scanning, setScanning] = useState(false)
  const load = (endpoint) => {
    setScanning(true)
    return call(endpoint).then(setView).catch(() => setView({ detected: [], profiles: [], custom: [] })).finally(() => setScanning(false))
  }
  useEffect(() => { if (wanted && view === null) void load('local-agents') }, [wanted])
  const profiles = (view?.profiles ?? [])
    .filter(profile => profile.available !== false)
    .map(profile => ({
      route: profile.route,
      baseRoute: profile.baseRoute,
      profileId: profile.id,
      name: profile.displayName ?? profile.name,
      version: profile.version,
      signIn: profile.signIn,
      signedIn: profile.signedIn,
      configDir: profile.configDir,
    }))
  const agents = view === null ? [] : [
    ...view.detected,
    ...profiles,
    ...view.custom.filter(agent => agent.available !== false).map(agent => ({ route: agent.route, name: agent.name, command: agent.command, args: agent.args, signedIn: null })),
  ]
  return { agents, known: view !== null, scanning, refresh: () => load('local-agent-refresh') }
}

export function RunModeConfirmation({ bot, roster, target, agent, onConfirm, onCancel, label, disabled }) {
  const title = t('Change what {name} runs on?', { name: bot.name })
  return h('div', { className: 'bt-runmode-confirm', role: 'group', 'aria-label': title },
    h('div', { className: 'bt-runmode-title' }, title),
    label ? h('strong', { className: 'bt-set-hint' }, label) : null,
    h('ul', { className: 'bt-runmode-notes' }, runModeNotes({ bot, roster, target, agent }).map(note => h('li', { key: note }, note))),
    h('div', { style: onCancel ? { display: 'flex', gap: 8 } : { display: 'contents' } },
      onCancel ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')) : null,
      h('button', { type: 'button', className: 'bt-send', disabled, onClick: onConfirm }, t('Change and start a new part'))))
}
