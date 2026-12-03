import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RunModeConfirmation } from '../src/client/run-mode-confirmation.js'
import { chatChoiceDetails, chatChoiceGroups, changesChatEngine, ownChatBot } from '../src/client/chat-model-picker.js'

const bot = { id: 'bot', sessionId: 'current', name: 'Writer' }

test('the picker belongs only to the current part of a Bot’s own chat', () => {
  const roster = {
    ready: true,
    byId: { bot, current: bot, earlier: bot },
    roomsById: { group: { sessionId: 'group' } },
    agentOf: { classic: 'agent' },
  }
  assert.equal(ownChatBot(roster, 'current'), bot)
  for (const sessionId of ['earlier', 'group', 'classic', undefined]) {
    assert.equal(ownChatBot(roster, sessionId), null)
  }
  assert.equal(ownChatBot({ ...roster, ready: false }, 'current'), null)
})

test('only engine changes need consent, including different profiles of the same CLI', () => {
  const current = (currentRef, pendingRef = null) => ({ currentRef, pendingRef })
  assert.equal(changesChatEngine(current('ds/flash'), 'other/pro'), false)
  assert.equal(changesChatEngine(current('ds/flash'), 'local-codex-cli/default'), true)
  assert.equal(changesChatEngine(current('local-codex-cli/default'), 'ds/pro'), true)
  assert.equal(changesChatEngine(current('local-codex-cli/default'), 'local-codex-cli/codex'), false)
  assert.equal(changesChatEngine(current('local-codex-cli/default'), 'local-codex-cli@work/default'), true)
  assert.equal(changesChatEngine(current('ds/flash', 'local-codex-cli/default'), 'local-codex-cli/codex'), false)
})

test('local agents group by route, not by a potentially identical provider name', () => {
  const model = { ref: 'ds/flash' }
  const row = (provider, name) => ({ provider, providerName: 'Codex', ref: `${provider}/${name}`, name })
  const first = row('local-codex-cli', 'default')
  const second = row('local-codex-cli', 'pro')
  const profile = row('local-codex-cli@work', 'default')
  const groups = chatChoiceGroups({ models: [model], localAgents: [first, profile, second] })
  assert.deepEqual(groups.map(({ group, choices }) => [group, choices.map(choice => choice.ref)]), [
    ['Models', ['ds/flash']],
    ['Codex', ['local-codex-cli/default', 'local-codex-cli/pro']],
    ['Codex', ['local-codex-cli@work/default']],
  ])
})

test('unknown capabilities are not listed as unsupported', () => {
  assert.deepEqual(chatChoiceDetails({ vision: null, tools: null, contextWindow: null }), [])
  assert.deepEqual(chatChoiceDetails({ needsKey: true, vision: false, tools: true, contextWindow: 1000 }), [
    'API key required', 'No vision', 'Tools', `${(1000).toLocaleString()} tokens`,
  ])
})

test('the shared engine confirmation warns about groups and local-agent limits', () => {
  const html = renderToStaticMarkup(h(RunModeConfirmation, {
    bot: { ...bot, private: true, capabilities: ['shared'] },
    roster: { rooms: [{ members: ['bot'] }, { members: ['bot'] }] },
    target: 'local-codex-cli@work/default',
    label: 'Codex · Default',
    agent: { name: 'Codex', signedIn: false },
    onCancel() {},
    onConfirm() {},
  }))
  assert.match(html, /Change what Writer runs on\?/)
  assert.match(html, /2 group chats each start a new part/)
  assert.match(html, /shared MCP servers and skills do not reach a local agent/)
  assert.match(html, /Codex is not signed in/)
  assert.match(html, /privacy rules of a private Bot/)
  assert.match(html, /Cancel/)
})
