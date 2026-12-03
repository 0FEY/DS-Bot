import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { ChatModelConfirmation } from './chat-model-confirmation.js'
import { isLocalRoute, routeOf } from './agent-route-ref.js'
import { call } from './api.js'
import { t } from './i18n.js'
import { useLinger } from './motion.js'
import { SelectMenu } from './select-menu.js'
import { currentPart } from './text.js'

export function ownChatBot(roster, sessionId) {
  const bot = roster.byId?.[sessionId]
  return roster.ready && bot && !roster.roomsById?.[sessionId] && currentPart(bot) === sessionId ? bot : null
}

export function changesChatEngine(state, target) {
  const engine = ref => isLocalRoute(ref) ? routeOf(ref) : 'model'
  return engine(state.pendingRef ?? state.currentRef) !== engine(target)
}

export function chatChoiceGroups({ models = [], localAgents = [] }) {
  const groups = new Map()
  for (const agent of localAgents) {
    if (!groups.has(agent.provider)) {
      groups.set(agent.provider, { group: agent.providerName, choices: [], local: true })
    }
    groups.get(agent.provider).choices.push(agent)
  }
  return [{ group: t('Models'), choices: models, local: false }, ...groups.values()].filter(group => group.choices.length > 0)
}

export function chatChoiceDetails(choice) {
  return [
    choice.needsKey ? t('API key required') : null,
    choice.vision === true ? t('Vision') : choice.vision === false ? t('No vision') : null,
    choice.tools === true ? t('Tools') : choice.tools === false ? t('No tools') : null,
    choice.contextWindow != null ? t('{count} tokens', { count: Number(choice.contextWindow).toLocaleString() }) : null,
  ].filter(Boolean)
}

const refreshOnError = code => code === 'bot/stale' || code === 'bot/not-found'

function SelectionNotice({ model, contextWarning }) {
  const slot = '{model}'
  const text = contextWarning
    ? t('Future messages will use {model} from the next part.', { model: slot })
    : t('This chat already uses {model}.', { model: slot })
  const [before, after] = text.split(slot)
  return h(Fragment, null,
    before, h('strong', null, model), after,
    contextWarning ? h('span', { style: { display: 'block' } },
      t('Earlier messages remain readable. The next part receives a limited handoff; it does not inherit the full working context or a local agent’s internal session.')) : null)
}

export function ChatModelPicker({ bot, roster, sessionId, actions }) {
  const [view, setView] = useState(null)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState(null)
  const [shown, leaving] = useLinger(target, 160)
  const [reload, setReload] = useState(0)
  const stopReading = useRef(undefined)
  const saving = useRef(false)
  const retired = useRef(false)
  const dismiss = () => setTarget(null)

  useEffect(() => {
    if (saving.current || retired.current) return undefined
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    let stopped = false
    const stop = () => {
      stopped = true
      controller?.abort()
    }
    stopReading.current = stop
    void call('chat-model-choices', { sessionId }, controller?.signal).then(choices => {
      if (stopped) return
      setView(choices)
      setLoadError('')
    }).catch(failure => {
      if (stopped) return
      if (refreshOnError(failure.code)) setView(null)
      setLoadError(failure.message)
    })
    return stop
  }, [sessionId, roster.revision, roster.modelsKey, reload])

  const save = async (choice, confirm = false) => {
    if (saving.current || !view) return
    saving.current = true
    stopReading.current?.()
    setBusy(true)
    setError('')
    try {
      const selection = await call('chat-model-select', { sessionId, ref: choice.ref, ...(confirm ? { confirm: true } : {}) })
      dismiss()
      const model = selection.label ?? /^(?:Future messages will use (.+) from the next part\.|This chat already uses (.+)\.)$/u
        .exec(selection.notice)?.slice(1).find(Boolean) ?? labelOf(choice.ref)
      actions.notice({ kind: 'success', content: h(SelectionNotice, { model, contextWarning: selection.contextWarning }) })
      if (selection.sessionId !== sessionId) {
        retired.current = true
        setView(null)
        // The roster moves the composer to the new part; never re-read the old id.
        return
      }
      setView({ ...view, currentRef: selection.currentRef, pendingRef: selection.pendingRef })
      setReload(count => count + 1)
    } catch (failure) {
      if (failure.code === 'bot/confirm-engine' && !confirm) {
        setTarget(choice)
      } else {
        dismiss()
        if (refreshOnError(failure.code)) {
          setView(null)
          await actions.refreshModels?.()
          setReload(count => count + 1)
        }
        setError(failure.message)
      }
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const choices = [...(view?.models ?? []), ...(view?.localAgents ?? [])]
  const labelOf = ref => {
    const choice = choices.find(entry => entry.ref === ref)
    return choice ? (isLocalRoute(ref) ? `${choice.providerName} · ${choice.name}` : choice.name) : ref
  }
  const pick = ref => {
    const choice = choices.find(entry => entry.ref === ref)
    if (!choice) return
    setError('')
    if (changesChatEngine(view, ref)) setTarget(choice)
    else void save(choice)
  }
  const active = labelOf(view ? view.currentRef : bot.appliedModel ?? bot.model) ?? t('Choose a model')
  const pending = view?.pendingRef ? t('Next part: {model}', { model: labelOf(view.pendingRef) }) : null
  const options = view ? chatChoiceGroups(view).map(({ group, choices: items, local }) => ({
    group: local ? `${t('Local agents')} · ${group}` : group,
    options: items.map(choice => ({
      value: choice.ref,
      label: choice.name,
      detail: [local ? null : choice.providerName, ...chatChoiceDetails(choice), choice.ref === view.pendingRef ? t('Next part') : null].filter(Boolean).join(' · '),
      title: choice.ref,
      disabled: choice.needsKey,
    })),
  })) : []

  if (retired.current) return null
  return h(Fragment, null,
    h(SelectMenu, {
      value: view?.currentRef,
      options,
      triggerLabel: active,
      variant: 'compact',
      minMenuWidth: 220,
      'aria-label': t('Chat model: {model}', { model: active }),
      allowReselect: true,
      disabled: busy,
      onChange: pick,
    }),
    pending ? h('span', { className: 'bt-tag', title: pending, 'aria-label': pending }, t('Next part')) : null,
    error || loadError ? h('span', { className: 'bt-mic-note bt-mic-note-action', style: { whiteSpace: 'normal' }, role: 'alert' },
      error || loadError,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setError(''); setLoadError(''); setReload(count => count + 1) } }, t('Refresh'))) : null,
    shown ? h(ChatModelConfirmation, {
      bot, roster, choice: shown, label: labelOf(shown.ref), busy,
      leaving,
      onConfirm: () => void save(shown, true),
      onCancel: dismiss,
    }) : null)
}
