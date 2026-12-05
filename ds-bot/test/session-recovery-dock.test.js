import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export { SessionRecoveryDock, SESSION_RECOVERY_CSS } from './src/client/session-recovery-card.js'
`)

function loadRecoveryDock() {
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  const fn = new Function('module', 'exports', 'require', code)
  fn(mod, mod.exports, () => fake.React)
  const render = (props) => fake.render(fake.React.createElement(mod.exports.SessionRecoveryDock, props))
  return { ...mod.exports, fake, render }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

test('SessionRecoveryDock inspects corrupt Main Bot session on DSH plugin openError and shows runnable repair command', async () => {
  const { render, SESSION_RECOVERY_CSS } = loadRecoveryDock()
  assert.match(SESSION_RECOVERY_CSS, /\.bt-session-recovery/)

  const copiedTexts = []
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (text) => { copiedTexts.push(text) } } },
  })
  try {
    const inspectCalls = []
    const record = {
      sessionId: 'main-bot',
      status: 'repairable',
      repairable: true,
      strategy: 'move-replacements-before-turn-end',
      shell: 'sh',
      logPath: '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd',
      violationSummary: '4x tool-result-outside-turn',
      checkCommand: "ds-bot repair-session --check '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd'",
      verifyRepairedCommand: "ds-bot repair-session --check '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd.repaired'",
      recoveryCommand: "ds-bot repair-session '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd' '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd.repaired'",
      directCheckCommand: "'/Applications/DSH/node' '/tmp/plugin/bin/ds-bot-cli.mjs' repair-session --check '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd'",
      directVerifyRepairedCommand: "'/Applications/DSH/node' '/tmp/plugin/bin/ds-bot-cli.mjs' repair-session --check '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd.repaired'",
      directRecoveryCommand: "'/Applications/DSH/node' '/tmp/plugin/bin/ds-bot-cli.mjs' repair-session '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd' '/tmp/dsh/sessions/main-bot.v4.jsonl.zstd.repaired'",
    }
    const deferred = Promise.withResolvers()
    const props = {
      sessionId: 'main-bot',
      useSession: (sel) => sel({
        openState: 'error',
        openError: {
          code: 'gateway/internal',
          message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn',
        },
      }),
      useRoster: (sel) => sel({
        byId: { 'main-bot': { id: 'main-bot', name: 'Chief' } },
        roomsById: {},
        corruptSessions: {},
      }),
      actions: {
        inspectSessionRecovery: (...args) => {
          inspectCalls.push(args)
          return deferred.promise
        },
      },
    }

    // Initial render kicks off read-only inspection without forwarding client error text.
    const loadingTree = render(props)
    assert.equal(inspectCalls.length, 1)
    assert.deepEqual(inspectCalls[0], ['main-bot'])
    assert.match(textOf(loadingTree), /Checking whether this conversation log can be repaired/)

    // Once inspection finishes, re-render shows the repairable guidance card & commands.
    deferred.resolve(record)
    await Promise.resolve()
    await Promise.resolve()
    const readyTree = render(props)
    assert.equal(inspectCalls.length, 1, 'same session error must not loop inspection calls')
    assert.match(textOf(readyTree), /This conversation log needs offline repair/)
    assert.match(textOf(readyTree), /\.repaired copy.*--check.*strict DSH validation exits 0.*back up the original log.*replace it/i)
    assert.match(textOf(readyTree), /4x tool-result-outside-turn/)
    assert.match(textOf(readyTree), /\/tmp\/dsh\/sessions\/main-bot\.v4\.jsonl\.zstd/)
    const codeNodes = findAll(readyTree, n => n.type === 'code')
    assert.equal(codeNodes.length, 1)
    assert.equal(textOf(codeNodes[0]), record.directRecoveryCommand)

    const repairBtn = findAll(readyTree, n => n.type === 'button' && textOf(n).includes('Copy repair command'))[0]
    const verifyBtn = findAll(readyTree, n => n.type === 'button' && textOf(n).includes('Copy verify command'))[0]
    assert.ok(repairBtn && verifyBtn)
    repairBtn.props.onClick()
    verifyBtn.props.onClick()
    await Promise.resolve()
    assert.deepEqual(copiedTexts, [record.directRecoveryCommand, record.directVerifyRepairedCommand])
    assert.match(copiedTexts[1], /\.repaired'$/, 'verify button must target the .repaired copy, not the original log')
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav)
    else delete globalThis.navigator
  }
})

test('SessionRecoveryDock handles unrepairable, repaired-on-disk, standalone host quarantine, and healthy sessions', () => {
  const { render } = loadRecoveryDock()
  const rosterBase = { byId: { 'main-bot': { id: 'main-bot', name: 'Chief' } }, roomsById: {} }

  // 1) Standalone Desktop mode (no useSession): reads host-quarantined unrepairable record.
  const unrepairableTree = render({
    sessionId: 'main-bot',
    useRoster: (sel) => sel({
      ...rosterBase,
      corruptSessions: {
        'main-bot': {
          sessionId: 'main-bot',
          status: 'unrepairable',
          repairable: false,
          logPath: '/tmp/sessions/main-bot.v4.jsonl.zstd',
          violationSummary: '1x image-offload-invalid',
          checkCommand: 'ds-bot repair-session --check "/tmp/sessions/main-bot.v4.jsonl.zstd"',
          recoveryCommand: 'ds-bot repair-session "/tmp/sessions/main-bot.v4.jsonl.zstd" "/tmp/sessions/main-bot.v4.jsonl.zstd.repaired"',
        },
      },
    }),
    actions: {},
  })
  assert.match(textOf(unrepairableTree), /This conversation log could not be read/)
  assert.equal(findAll(unrepairableTree, n => n.type === 'button' && textOf(n).includes('Copy repair command')).length, 0)
  assert.equal(findAll(unrepairableTree, n => n.type === 'button' && textOf(n).includes('Copy check command')).length, 1)

  // 2) Healthy open session renders nothing even if host record has not cleared yet.
  const openTree = render({
    sessionId: 'main-bot',
    useSession: (sel) => sel({ openState: 'open', openError: null }),
    useRoster: (sel) => sel({
      ...rosterBase,
      corruptSessions: {
        'main-bot': { sessionId: 'main-bot', status: 'repairable', repairable: true },
      },
    }),
    actions: {},
  })
  assert.equal(openTree, null)

  // 3) Non-team session renders nothing.
  const otherTree = render({
    sessionId: 'plain-session',
    useSession: (sel) => sel({ openState: 'error', openError: { message: 'stored log is corrupt: SessionFormatError' } }),
    useRoster: (sel) => sel({ ...rosterBase, corruptSessions: {} }),
    actions: {},
  })
  assert.equal(otherTree, null)

  // 4) Windows PowerShell record labels the target shell explicitly.
  const psTree = render({
    sessionId: 'main-bot',
    useRoster: (sel) => sel({
      ...rosterBase,
      corruptSessions: {
        'main-bot': {
          sessionId: 'main-bot',
          status: 'repairable',
          repairable: true,
          shell: 'powershell',
          logPath: 'C:\\ProgramData\\ds-bot\\m1.v4.jsonl.zstd',
          violationSummary: '1x tool-result-outside-turn',
          directRecoveryCommand: "& 'C:\\Program Files\\node.exe' 'C:\\ProgramData\\ds-bot\\ds-bot-cli.mjs' repair-session 'C:\\ProgramData\\ds-bot\\m1.v4.jsonl.zstd' 'C:\\ProgramData\\ds-bot\\m1.v4.jsonl.zstd.repaired'",
        },
      },
    }),
    actions: {},
  })
  assert.match(textOf(psTree), /PowerShell/)
  assert.match(textOf(psTree), /& 'C:\\Program Files\\node\.exe'/)

  // 5) Unverified record (built-in structural check passed while DSH still rejected the log)
  //    must keep the diagnostic card and check command visible rather than claiming healthy.
  const unverifiedTree = render({
    sessionId: 'main-bot',
    useRoster: (sel) => sel({
      ...rosterBase,
      corruptSessions: {
        'main-bot': {
          sessionId: 'main-bot',
          status: 'unverified',
          repairable: false,
          logPath: '/tmp/sessions/main-bot.v4.jsonl.zstd',
          violationSummary: 'none',
          directCheckCommand: "'/node' '/cli.mjs' repair-session --check '/tmp/sessions/main-bot.v4.jsonl.zstd'",
        },
      },
    }),
    actions: {},
  })
  assert.match(textOf(unverifiedTree), /This conversation log could not be read/)
  assert.equal(findAll(unverifiedTree, n => n.type === 'button' && textOf(n).includes('Copy check command')).length, 1)

  // 6) Desktop mode copy names DS Bot (never internal DeepSeek Harness / DSH) and CSS keeps 12px breathing room.
  const desktopUnrepairable = render({
    sessionId: 'main-bot',
    desktop: true,
    useRoster: (sel) => sel({
      ...rosterBase,
      corruptSessions: {
        'main-bot': {
          sessionId: 'main-bot',
          status: 'unrepairable',
          repairable: false,
          logPath: '/tmp/sessions/main-bot.v4.jsonl.zstd',
          violationSummary: '1x parse-error',
        },
      },
    }),
    actions: {},
  })
  assert.match(textOf(desktopUnrepairable), /Quit DS Bot and run the command below/)
  assert.doesNotMatch(textOf(desktopUnrepairable), /DeepSeek Harness/)

  const desktopRepairable = render({
    sessionId: 'main-bot',
    desktop: true,
    useRoster: (sel) => sel({
      ...rosterBase,
      corruptSessions: {
        'main-bot': {
          sessionId: 'main-bot',
          status: 'repairable',
          repairable: true,
          logPath: '/tmp/sessions/main-bot.v4.jsonl.zstd',
          violationSummary: '1x tool-result-outside-turn',
        },
      },
    }),
    actions: {},
  })
  assert.match(textOf(desktopRepairable), /Quit DS Bot, run the command below/)
  assert.doesNotMatch(textOf(desktopRepairable), /DeepSeek Harness|strict DSH validation/)
})

test('SESSION_RECOVERY_CSS keeps breathing room between command block and footer buttons', () => {
  const { SESSION_RECOVERY_CSS } = loadRecoveryDock()
  assert.match(SESSION_RECOVERY_CSS, /\.bt-recovery-cmd\{[^}]*margin:8px 16px 12px/)
  assert.match(SESSION_RECOVERY_CSS, /\.bt-q-raised\.bt-session-recovery \.bt-q-foot\{[^}]*padding:0 16px 12px/)
})
