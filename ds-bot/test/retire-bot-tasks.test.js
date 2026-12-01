// Tests for retiring per-Bot background task sub-sessions (L3) and live
// foreground-to-background handoff (L4) while keeping multi-Bot delegation,
// slow shell native background jobs, and safe legacy upgrade migration (#2808).
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { TEAM_TOOLS, BACKGROUND_WAIT_MS } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
const disposers = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-retire-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (disposers.length > 0) {
    try { await disposers.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('Retire per-Bot background task sub-sessions and fg-handoff (#2808)', () => {
  it('registers zero task_* tools while keeping delegate_work, cancel_work, note_bot, and slow shell background config', () => {
    const retired = ['task_start', 'task_send', 'task_stop', 'task_list', 'task_read']
    for (const name of retired) {
      assert.equal(TEAM_TOOLS.includes(name), false, `${name} must not remain in TEAM_TOOLS`)
    }
    assert.ok(TEAM_TOOLS.includes('delegate_work'))
    assert.ok(TEAM_TOOLS.includes('cancel_work'))
    assert.ok(TEAM_TOOLS.includes('note_bot'))
    assert.equal(BACKGROUND_WAIT_MS, 5_000)

    const home = makeHome('tools')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    const names = rt.teamTools.map(tool => tool.name)
    for (const name of retired) {
      assert.equal(names.includes(name), false, `${name} must not be registered in rt.teamTools`)
    }
  })

  it('refuses fg-handoff and per-Bot task creation with bot/unsupported and exposes empty task views', async () => {
    const home = makeHome('unsupported')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())

    assert.equal(rt.canMoveForeground(), false)
    assert.deepEqual(rt.canBackgroundView(), {})
    assert.equal(rt.shouldSpawnPeerTask(), false)
    assert.equal(rt.mustIsolateHiddenWork(), false)
    assert.deepEqual(rt.taskViewOf({ id: 'b1', tasks: [{ id: 't1', status: 'running' }] }), [])

    await assert.rejects(
      () => rt.moveForegroundToBackground({ botId: 'b1' }),
      err => err?.code === 'bot/unsupported',
    )
    await assert.rejects(
      () => rt.startTask('s1', { title: 'x', brief: 'y' }),
      err => err?.code === 'bot/unsupported',
    )
  })

  it('cleanly retires legacy active bot.tasks[] in state.json and task:* works in SQLite on startup without losing archived session ids', async () => {
    const home = makeHome('legacy-upgrade')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'main',
      bots: {
        main: {
          id: 'main',
          name: 'Chief',
          sessionId: 'sess-main',
          createdAt: 1,
          segments: [],
          tasks: [
            { id: 't-active', title: 'Old running task', sessionId: 'sess-t-active', status: 'running', createdAt: 10, updatedAt: 10 },
            { id: 't-done', title: 'Old finished task', sessionId: 'sess-t-done', status: 'done', createdAt: 5, finishedAt: 8 },
          ],
        },
      },
      rooms: {},
      pendingHandoffInputs: [{ id: 'stale-1', botId: 'main' }],
    }), 'utf8')

    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Seed a legacy open `task:*` row in coordination.sqlite AND a live Bot-to-Bot delegation work
    // (which uses `logicalAddress: task:<exchangeId>` with a real request).
    const db = rt.coordDb
    db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    db.createWork({
      workId: 'task:t-active',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:t-active',
      sessionId: 'sess-t-active',
    })
    db.createWork({
      workId: 'ex-live-delegation',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:ex-live-delegation',
      sessionId: 'sess-main',
      title: 'Real multi-Bot delegation',
    })
    db.receiveMessage({
      workId: 'ex-live-delegation',
      kind: 'request',
      senderBotId: 'helper',
      bodyPreview: 'Please review PR',
    })

    const res = await rt.reconcileTasksAfterRestart()
    assert.ok(res.retiredStateTasks >= 1)
    assert.equal(res.retiredCoordWorks, 1)

    const bot = rt.botOf('main')
    const retired = bot.tasks.find(t => t.id === 't-active')
    assert.equal(retired.status, 'stopped')
    assert.equal(retired.retired, true)
    assert.equal(retired.sessionId, 'sess-t-active', 'historical sessionId must stay intact for archive recall')
    assert.equal(bot.tasks.find(t => t.id === 't-done').status, 'done')
    assert.equal(rt.state.pendingHandoffInputs, undefined)

    // Legacy `task:*` work is settled stopped; live Bot-to-Bot delegation (even with `task:*` logicalAddress) is untouched.
    assert.equal(db.getWork('task:t-active').status, 'stopped')
    assert.notEqual(db.getWork('ex-live-delegation').status, 'stopped')
  })
})
