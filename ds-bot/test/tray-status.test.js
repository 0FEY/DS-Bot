import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { botAvatarSvg, selectTrayBots } from '../src/client/tray-status.js'

describe('tray status selection', () => {
  test('ranks waiting > working > unread > idle and falls back to recent activity', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', role: 'Coordinator', sessionId: 's-main', color: 'deepseek', avatar: { shape: 'whale' } },
        { id: 'b-idle-old', name: 'Old', role: 'Archive', sessionId: 's-old' },
        { id: 'b-idle-new', name: 'New', role: 'Notes', sessionId: 's-new' },
        { id: 'b-unread', name: 'Helm', role: 'Design', sessionId: 's-unread' },
        { id: 'b-work', name: 'Lark', role: 'Ops', sessionId: 's-work' },
        { id: 'b-wait', name: 'Rate', role: 'QA', sessionId: 's-wait' },
        { id: 'b-hidden', name: 'Secret', sessionId: 's-hidden', hidden: true },
      ],
      inbox: { items: [{ id: 'in-1', botId: 'b-wait', group: 'decide', kind: 'approval' }] },
      botTails: {
        'b-idle-old': { lastAt: 1000 },
        'b-idle-new': { lastAt: 5000 },
        main: { lastAt: 3000 },
      },
    }
    const statuses = new Map([
      ['s-unread', { completionUnread: true }],
      ['s-work', { running: true }],
    ])
    const rows = selectTrayBots({ roster, statuses })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b-wait', 'waiting'],
        ['b-work', 'working'],
        ['b-unread', 'unread'],
        ['b-idle-new', 'idle'],
        ['main', 'idle'],
        ['b-idle-old', 'idle'],
      ],
    )
    assert.equal(rows.some(row => row.id === 'b-hidden'), false, 'hidden non-main Bots are excluded')
  })

  test('detects group-chat working state and completion unread map', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        { id: 'b1', name: 'Worker', sessionId: 's-b1' },
        { id: 'b2', name: 'Replied', sessionId: 's-b2' },
      ],
    }
    const rows = selectTrayBots({
      roster,
      statuses: new Map(),
      completions: { 's-b2': true },
      work: { rooms: { r1: [{ botId: 'b1', tool: 'bash' }] } },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b1', 'working'],
        ['b2', 'unread'],
        ['main', 'idle'],
      ],
    )
  })

  test('expands past default max up to maxActive when many Bots are active', () => {
    const bots = Array.from({ length: 10 }, (_, i) => ({
      id: `b${i}`,
      name: `Bot ${i}`,
      sessionId: `s${i}`,
    }))
    const statuses = new Map(bots.slice(0, 9).map(bot => [bot.sessionId, { running: true }]))
    const rows = selectTrayBots({ roster: { bots }, statuses, max: 6, maxActive: 8 })
    assert.equal(rows.length, 8)
  })
})

describe('tray avatar SVG', () => {
  test('renders standalone SVG with concrete colors and no CSS variables', () => {
    const light = botAvatarSvg('whale', 'black', { dark: false })
    const dark = botAvatarSvg('whale', 'black', { dark: true })
    const grad = botAvatarSvg('star', 'aurora', { dark: false })
    const custom = botAvatarSvg('bear', '#12ab34', { dark: false })

    for (const svg of [light, dark, grad, custom]) {
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
      assert.doesNotMatch(svg, /var\(--/, 'standalone SVG must not use CSS variables')
    }
    assert.match(light, /fill="#000000"/)
    assert.match(dark, /fill="#FFFFFF"/)
    assert.match(grad, /linearGradient id="g"/)
    assert.match(custom, /fill="#12ab34"/)
  })
})
