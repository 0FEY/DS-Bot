// Concurrency, write-ahead durability, and idempotency tests for mail-send-answer.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const { mailSecretName } = await import('../src/host/connectors/mail/presets.js')

const ACCOUNT_ADDRESS = 'sender@mail.test'
const ACCOUNT = {
  id: 'm1',
  address: ACCOUNT_ADDRESS,
  provider: 'other',
  auth: 'password',
  imap: { host: 'imap.mail.test', port: 993, secure: true },
  smtp: { host: 'smtp.mail.test', port: 465, secure: true },
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  connectors: { mail: { accounts: { m1: ACCOUNT } } },
}

const makeHome = (extra = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-mail-lock-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  return home
}

const readDiskState = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))

async function setupMailRuntime(t, { home = makeHome(), connect, cleanupHome = true } = {}) {
  const ctx = fakeContext()
  const delivered = []
  const warnings = []
  const rt = createRuntime(ctx, { home, github: false, mail: { connect } })
  t.after(async () => {
    await ctx.dispose()
    if (cleanupHome) rmSync(home, { recursive: true, force: true })
  })
  await rt.load()
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(ACCOUNT_ADDRESS, 'PASSWORD'),
    value: 'APP-PASS',
    label: 'test',
  })
  rt.deliver = async (note) => {
    delivered.push(note)
  }
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args)
    return origWarn?.(...args)
  }
  return { rt, ctx, home, delivered, warnings }
}

async function createPendingCard(rt, args = {}) {
  const sendTool = rt.teamTools.find(d => d.name === 'mail_send')
  assert.ok(sendTool, 'mail_send tool must be registered')
  await sendTool.execute(
    { to: 'alice@example.test', subject: 'Quarterly Report', body: 'Initial body', ...args },
    { agent: { id: 'm1' }, callId: `call-${Date.now()}-${Math.random()}`, concludeTurn: () => {} },
  )
  const request = rt.state.mailRequests.m1.at(-1)
  assert.equal(request.status, 'pending')
  return request
}

test('concurrent double choice: send calls session.send strictly once and rejects the second caller', async (t) => {
  const sendStarted = Promise.withResolvers()
  const releaseSend = Promise.withResolvers()
  const sentPayloads = []
  const { rt, home, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send(payload) {
        sentPayloads.push(payload)
        sendStarted.resolve()
        await releaseSend.promise
      },
    }),
  })

  const request = await createPendingCard(rt)
  const first = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await sendStarted.promise

  const second = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await assert.rejects(second, err => err?.code === 'bot/conflict' && err?.status === 409)

  releaseSend.resolve()
  assert.equal(await first, true)

  assert.equal(sentPayloads.length, 1)
  assert.equal(request.status, 'sent')
  assert.equal(request.sendingAt, undefined)
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).status, 'sent')
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /The user sent "Quarterly Report"/)

  // A third call after completion is also rejected as already answered.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sentPayloads.length, 1)
})

test('concurrent double choice: send during connect() still calls session.send strictly once', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  let sendCalls = 0
  const { rt } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send() { sendCalls += 1 },
      }
    },
  })

  const request = await createPendingCard(rt)
  const first = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await connectStarted.promise

  const second = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await assert.rejects(second, err => err?.code === 'bot/conflict' && err?.status === 409)

  releaseConnect.resolve()
  assert.equal(await first, true)
  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
})

test('concurrent choice: cancel while send is in flight is rejected without conflicting notifications', async (t) => {
  const sendStarted = Promise.withResolvers()
  const releaseSend = Promise.withResolvers()
  let sendCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        sendStarted.resolve()
        await releaseSend.promise
      },
    }),
  })

  const request = await createPendingCard(rt)
  const sendPromise = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await sendStarted.promise

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )

  releaseSend.resolve()
  assert.equal(await sendPromise, true)

  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
  const mailNotes = delivered.filter(n => n.role === 'mail')
  assert.equal(mailNotes.length, 1)
  assert.match(mailNotes[0].text, /The user sent/)
  assert.doesNotMatch(mailNotes[0].text, /Nothing was sent/)
})

test('concurrent choice: send while cancel save is in flight is rejected and never sends', async (t) => {
  const saveStarted = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  let sendCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt)
  const origSave = rt.save
  let gateCancelSave = true
  rt.save = async (opts) => {
    if (gateCancelSave) {
      gateCancelSave = false
      saveStarted.resolve()
      await releaseSave.promise
    }
    return origSave(opts)
  }

  const cancelPromise = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' })
  await saveStarted.promise

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )

  releaseSave.resolve()
  assert.equal(await cancelPromise, true)
  assert.equal(sendCalls, 0)
  assert.equal(request.status, 'canceled')
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /Nothing was sent/)
})

test('concurrent send with mutated body.fields is rejected and cannot drift the in-flight snapshot', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  const sentPayloads = []
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send(payload) { sentPayloads.push(payload) },
      }
    },
  })

  const request = await createPendingCard(rt, {
    to: 'original@example.test',
    subject: 'Original Subject',
    body: 'Original Body',
  })

  const first = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    fields: {
      to: 'intended@example.test',
      cc: 'cc-ok@example.test',
      subject: 'Intended Subject',
      body: 'Intended Body',
    },
  })
  await connectStarted.promise

  // A competing request tries to mutate fields and add an allow-recipient rule mid-flight.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      fields: {
        to: 'attacker@evil.test',
        cc: 'spy@evil.test',
        bcc: 'hidden@evil.test',
        subject: 'Tampered Subject',
        body: 'Tampered Body',
      },
      rule: 'allow-recipient',
    }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )

  // Even direct external mutation of the request object while connect() is pending
  // cannot alter the immutable snapshot captured by the lock holder.
  request.to = 'mutated-externally@evil.test'
  request.subject = 'Mutated Externally'
  request.body = 'Mutated Body'

  releaseConnect.resolve()
  assert.equal(await first, true)

  assert.equal(sentPayloads.length, 1)
  assert.equal(sentPayloads[0].to, 'intended@example.test')
  assert.equal(sentPayloads[0].cc, 'cc-ok@example.test')
  assert.equal(sentPayloads[0].bcc, undefined)
  assert.equal(sentPayloads[0].subject, 'Intended Subject')
  assert.equal(sentPayloads[0].text, 'Intended Body')

  const persisted = readDiskState(home).mailRequests.m1.find(r => r.id === request.id)
  assert.equal(persisted.status, 'sent')
  assert.equal(persisted.to, 'intended@example.test')
  assert.equal(persisted.subject, 'Intended Subject')
  assert.equal(persisted.body, 'Intended Body')
  assert.deepEqual(rt.mailView().allowedRecipients, [])
})

test('write-ahead sending status persists before session.send and blocks re-send after crash/restart', async (t) => {
  const home = makeHome()
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const sendEntered = Promise.withResolvers()
  const neverFinish = Promise.withResolvers()
  let firstRuntimeSends = 0

  const firstRun = await setupMailRuntime(t, {
    home,
    cleanupHome: false,
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        firstRuntimeSends += 1
        sendEntered.resolve()
        await neverFinish.promise
      },
    }),
  })

  const request = await createPendingCard(firstRun.rt)
  const inFlight = firstRun.rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await sendEntered.promise

  // Disk MUST already contain the durable write-ahead 'sending' state before session.send finishes.
  const diskDuringSend = readDiskState(home).mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskDuringSend.status, 'sending')
  assert.equal(typeof diskDuringSend.sendingAt, 'number')
  assert.equal(firstRuntimeSends, 1)

  // Simulate abrupt process crash: dispose first runtime while send never completes,
  // then start a fresh runtime from the same home directory.
  await firstRun.ctx.dispose()
  neverFinish.resolve()
  await inFlight.catch(() => {})

  let secondRuntimeSends = 0
  const secondRun = await setupMailRuntime(t, {
    home,
    cleanupHome: false,
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { secondRuntimeSends += 1 },
    }),
  })

  const reloaded = secondRun.rt.state.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(reloaded.status, 'sending')

  // Restarted runtime must reject both send and cancel on the orphaned 'sending' record.
  await assert.rejects(
    secondRun.rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  await assert.rejects(
    secondRun.rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(secondRuntimeSends, 0)
})

test('connect and resolveAttachments failures settle cleanly without calling session.send or leaking lock', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-mail-att-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const attFile = join(workDir, 'note.txt')
  writeFileSync(attFile, 'hello')

  let failConnect = true
  let sendCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => {
      if (failConnect) throw new Error('ECONNREFUSED smtp.mail.test')
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send() { sendCalls += 1 },
      }
    },
  })
  rt.sessionFolder = () => workDir

  // 1. connect() failure before session.send: status is 'failed' (never 'sending'), lock released.
  const req1 = await createPendingCard(rt)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: req1.id, choice: 'send' }), true)
  assert.equal(req1.status, 'failed')
  assert.equal(req1.sendingAt, undefined)
  assert.match(String(req1.error), /ECONNREFUSED/)
  assert.equal(sendCalls, 0)
  assert.match(delivered.at(-1).text, /You can try mail_send again/)

  // 2. resolveAttachments() failure before session.send: file removed between mail_send and approval.
  failConnect = false
  const req2 = await createPendingCard(rt, { attachments: ['note.txt'] })
  rmSync(attFile)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: req2.id, choice: 'send' }), true)
  assert.equal(req2.status, 'failed')
  assert.equal(req2.sendingAt, undefined)
  assert.equal(sendCalls, 0)

  // 3. Subsequent retry via a fresh mail_send card succeeds cleanly.
  const req3 = await createPendingCard(rt)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: req3.id, choice: 'send' }), true)
  assert.equal(req3.status, 'sent')
  assert.equal(sendCalls, 1)
})

test('write-ahead save failure before session.send restores pending state and allows safe retry on same card', async (t) => {
  let sendCalls = 0
  const { rt } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt, { to: 'orig@example.test', subject: 'Orig' })
  const origSave = rt.save
  let failNextRequiredSave = true
  rt.save = async (opts) => {
    if (opts?.required === true && failNextRequiredSave) {
      failNextRequiredSave = false
      throw new Error('disk full')
    }
    return origSave(opts)
  }

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      fields: { to: 'edited@example.test', subject: 'Edited' },
      rule: 'allow-recipient',
    }),
    /disk full/,
  )

  // Nothing was sent; fields, rules, and status rolled back cleanly to 'pending'; lock released.
  assert.equal(sendCalls, 0)
  assert.equal(request.status, 'pending')
  assert.equal(request.sendingAt, undefined)
  assert.equal(request.to, 'orig@example.test')
  assert.equal(request.subject, 'Orig')
  assert.deepEqual(rt.mailView().allowedRecipients, [])

  // Retrying the exact same card now succeeds once storage recovers.
  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      fields: { to: 'edited@example.test', subject: 'Edited' },
      rule: 'allow-recipient',
    }),
    true,
  )
  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
  assert.deepEqual(rt.mailView().allowedRecipients, ['edited@example.test'])
})

test('post-send rt.save failure keeps status sent in memory, keeps sending on disk, and never reverts to pending', async (t) => {
  let sendCalls = 0
  const { rt, home, delivered, warnings } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt)
  const origSave = rt.save
  let requiredSaves = 0
  rt.save = async (opts) => {
    if (opts?.required === true) {
      requiredSaves += 1
      // First required save is the write-ahead 'sending' commit; let it succeed.
      // Second required save is the post-send 'sent' commit; fail it.
      if (requiredSaves === 2) throw new Error('EIO post-send write failed')
    }
    return origSave(opts)
  }

  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }), true)

  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent', 'in-memory status must remain sent after external send succeeded')
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).status, 'sending', 'disk must retain write-ahead sending status, never pending')
  assert.ok(warnings.some(args => String(args[0]).includes('saving final status failed')))
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /The user sent/)

  // Retrying the card cannot send a duplicate email.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sendCalls, 1)
})

test('session.send failure after write-ahead save settles as failed and never reverts to pending', async (t) => {
  let sendCalls = 0
  const { rt, home, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        throw new Error('550 recipient rejected')
      },
    }),
  })

  const request = await createPendingCard(rt)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }), true)
  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'failed')
  assert.equal(request.sendingAt, undefined)
  assert.match(String(request.error), /550 recipient rejected/)
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).status, 'failed')
  assert.match(delivered.at(-1).text, /Sending "Quarterly Report" failed/)

  // Same card cannot be re-submitted after session.send threw.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sendCalls, 1)
})

test('read-only mode rejects upfront and cancel save failure rolls back cleanly without notifying Bot', async (t) => {
  let connectCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => {
      connectCalls += 1
      return { kind: 'imap', usable: true, async close() {}, async send() {} }
    },
  })

  const request = await createPendingCard(rt, { to: 'keep@example.test', subject: 'Keep' })

  // 1. Read-only mode rejects upfront before lock/mutation/connect.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another DS Bot window is open'
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send', fields: { to: 'x@y.test' } }),
    err => err?.code === 'bot/read-only' && /Another DS Bot window/.test(err.message),
  )
  assert.equal(connectCalls, 0)
  assert.equal(request.status, 'pending')
  assert.equal(request.to, 'keep@example.test')
  rt.readOnly = origReadOnly

  // 2. Cancel save failure rolls back status/rules and does not notify Bot.
  const origSave = rt.save
  let failCancelSave = true
  rt.save = async (opts) => {
    if (opts?.required === true && failCancelSave) {
      failCancelSave = false
      throw new Error('lock lost during cancel')
    }
    return origSave(opts)
  }

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel', rule: 'allow-recipient' }),
    /lock lost during cancel/,
  )
  assert.equal(request.status, 'pending')
  assert.equal(request.settledAt, undefined)
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  assert.equal(delivered.filter(n => n.role === 'mail').length, 0)

  // 3. Subsequent cancel retry succeeds once save works.
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' }), true)
  assert.equal(request.status, 'canceled')
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /Nothing was sent/)
})

test('a new mail_send card while an earlier approval is in connect() does not cancel the in-flight card', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  const sentSubjects = []
  const { rt } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send(payload) { sentSubjects.push(payload.subject) },
      }
    },
  })

  const firstReq = await createPendingCard(rt, { subject: 'In-Flight Mail' })
  const sending = rt.connectorEndpoint('mail-send-answer', { requestId: firstReq.id, choice: 'send' })
  await connectStarted.promise

  // Bot creates a second send card while the first card is still in connect().
  const secondReq = await createPendingCard(rt, { subject: 'Next Mail' })
  assert.equal(firstReq.status, 'pending', 'in-flight request must not be canceled by a new mail_send')
  assert.equal(secondReq.status, 'pending')

  releaseConnect.resolve()
  assert.equal(await sending, true)
  assert.equal(firstReq.status, 'sent')
  assert.deepEqual(sentSubjects, ['In-Flight Mail'])
  assert.equal(secondReq.status, 'pending')
})
