import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocket as WsClient } from 'ws'
import {
  DeviceRegistry,
  HostLink,
  PROTOCOL_VERSION,
  RelayTransport,
  RpcClient,
  SecureTransport,
  createControlFrame,
  deviceIdFor,
  encodeControlFrame,
  generateKeyPair,
  randomToken,
  type HandshakeHello,
  type KeyPair,
} from '../src/index.ts'
import { DirectHostLink } from '../src/direct-host.ts'
import { startRelayServer } from '../server/server.ts'

function identity(keys: KeyPair = generateKeyPair()) {
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

function paired(device: ReturnType<typeof identity>) {
  return { deviceId: device.deviceId, identityKey: device.publicKey, name: 'paired', pairedAt: Date.now(), kind: 'phone' as const }
}

function connectPhone(
  url: string,
  host: { deviceId: string; publicKey: string },
  hello: HandshakeHello,
  phone = identity(),
  token = randomToken(),
) {
  const relay = new RelayTransport(url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: token,
    targetDeviceId: host.deviceId,
  })
  const secure = new SecureTransport(relay, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    hello,
    handshakeTimeoutMs: 2_000,
  })
  return { client: new RpcClient(secure, 5_000), phone, token }
}

function sendFrame(ws: WsClient, type: Parameters<typeof createControlFrame>[0], payload: unknown): void {
  ws.send(encodeControlFrame(createControlFrame(type, payload)))
}

function nextFrame(ws: WsClient, predicate: (frame: { type: string; payload: Record<string, unknown> }) => boolean, timeoutMs = 2_000) {
  return new Promise<{ type: string; payload: Record<string, unknown> }>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`timed out waiting for a control frame on socket state ${ws.readyState}`)), timeoutMs)
    const finish = (error?: Error, frame?: { type: string; payload: Record<string, unknown> }): void => {
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('close', onClose)
      if (error !== undefined) reject(error)
      else resolve(frame!)
    }
    const onMessage = (data: unknown): void => {
      const frame = JSON.parse(String(data)) as { type: string; payload: Record<string, unknown> }
      if (predicate(frame)) finish(undefined, frame)
    }
    const onClose = (code: number, reason: Buffer): void => finish(new Error(`socket closed while waiting for a control frame: ${code} ${reason.toString('utf8')}`))
    ws.on('message', onMessage)
    ws.once('close', onClose)
  })
}

function waitClose(ws: WsClient, timeoutMs = 2_000) {
  return new Promise<{ code: number; reason: string }>((resolve, reject) => {
    if (ws.readyState === WsClient.CLOSED) {
      resolve({ code: 1006, reason: '' })
      return
    }
    const timer = setTimeout(() => {
      ws.off('close', onClose)
      reject(new Error('socket did not close in time'))
    }, timeoutMs)
    const onClose = (code: number, reason: Buffer): void => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString('utf8') })
    }
    ws.once('close', onClose)
  })
}

async function openSocket(url: string): Promise<WsClient> {
  const ws = new WsClient(url)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

async function openPreauthSocket(url: string, device: ReturnType<typeof identity>, hostDeviceId: string) {
  const ws = await openSocket(url)
  const helloAck = nextFrame(ws, frame => frame.type === 'hello.ack')
  sendFrame(ws, 'hello', {
    role: 'client',
    deviceId: device.deviceId,
    identityKey: device.publicKey,
    accessToken: randomToken(),
    protocols: [PROTOCOL_VERSION],
    capabilities: ['transport.relay'],
  })
  await helloAck
  const accepted = nextFrame(ws, frame => frame.type === 'connect.accepted' || frame.type === 'connect.rejected' || frame.type === 'error')
  sendFrame(ws, 'connect.request', { hostDeviceId })
  const reply = await accepted
  assert.equal(reply.type, 'connect.accepted', `pre-auth connect was not accepted: ${JSON.stringify(reply)}`)
  return { ws, connectionId: String(reply.payload.connectionId) }
}

async function closeAll(sockets: WsClient[]): Promise<void> {
  for (const ws of sockets) {
    try { ws.terminate() } catch {}
  }
}

test('direct half-open Noise floods cannot consume ready slots or block the paired phone', async (t) => {
  const host = identity()
  const victim = identity()
  const registry = new DeviceRegistry([paired(victim)])
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async method => ({ ok: method }),
    maxPendingTunnels: 8,
    maxPendingTunnelsPerDevice: 8,
    handshakeTimeoutMs: 10_000,
  })
  const attackers: WsClient[] = []
  const clients: RpcClient[] = []
  try {
    link.start()
    await link.waitOnline()
    for (let index = 0; index < 20; index += 1) {
      attackers.push((await openPreauthSocket(link.url!, victim, host.deviceId)).ws)
    }
    assert.ok(attackers.some(ws => ws.readyState === WsClient.CLOSED || ws.readyState === WsClient.CLOSING), 'oldest half-open sockets were not evicted')

    const legit = connectPhone(link.url!, host, { name: 'Victim' }, victim)
    clients.push(legit.client)
    await legit.client.connect()
    assert.deepEqual(await legit.client.rpc('bot', { endpoint: 'ping' }), { ok: 'bot' })
    assert.deepEqual(link.connectedDevices(), [victim.deviceId])
  } finally {
    await closeAll(attackers)
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await link.stop()
  }
})

test('direct handshake timeout, handshake failure, and repeated connect.request close the unauthenticated peer', async () => {
  const host = identity()
  const victim = identity()
  const registry = new DeviceRegistry([paired(victim)])
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async () => null,
    handshakeTimeoutMs: 60,
  })
  const sockets: WsClient[] = []
  try {
    link.start()
    await link.waitOnline()

    const idle = await openPreauthSocket(link.url!, victim, host.deviceId)
    sockets.push(idle.ws)
    const timedOut = await waitClose(idle.ws)
    assert.equal(timedOut.code, 4001)
    assert.equal(timedOut.reason, 'HANDSHAKE_TIMEOUT')

    const badNoise = await openPreauthSocket(link.url!, victim, host.deviceId)
    sockets.push(badNoise.ws)
    const badNoiseClose = waitClose(badNoise.ws)
    sendFrame(badNoise.ws, 'secure.handshake', {
      connectionId: badNoise.connectionId,
      targetDeviceId: host.deviceId,
      step: 1,
      data: 'AAAA',
    })
    assert.equal((await badNoiseClose).reason, 'HANDSHAKE_FAILED')

    const repeated = await openPreauthSocket(link.url!, victim, host.deviceId)
    sockets.push(repeated.ws)
    const repeatedClose = waitClose(repeated.ws)
    sendFrame(repeated.ws, 'connect.request', { hostDeviceId: host.deviceId })
    assert.equal((await repeatedClose).reason, 'INVALID_MESSAGE')
  } finally {
    await closeAll(sockets)
    await link.stop()
  }
})

test('relay half-open Noise floods neither block a paired phone nor drop the host control socket', async () => {
  const server = await startRelayServer({ maxNewDevicesPerHour: 100 })
  const hostIdentity = identity()
  const victim = identity()
  const attackers = Array.from({ length: 24 }, () => identity())
  const registry = new DeviceRegistry([victim, ...attackers].map(paired))
  const statuses: string[] = []
  const host = new HostLink({
    url: server.url,
    identity: hostIdentity,
    accessToken: randomToken(),
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async method => ({ ok: method }),
    maxPendingTunnels: 8,
    maxPendingTunnelsPerDevice: 2,
    handshakeTimeoutMs: 10_000,
    retryMs: [50, 100],
    onStatus: status => { statuses.push(status) },
  })
  const attackSockets: WsClient[] = []
  const clients: RpcClient[] = []
  try {
    host.start()
    await host.waitOnline()
    const statusEventsAtOnline = statuses.length
    for (const attacker of attackers) {
      attackSockets.push((await openPreauthSocket(server.url, attacker, hostIdentity.deviceId)).ws)
    }

    const legit = connectPhone(server.url, hostIdentity, { name: 'Victim' }, victim)
    clients.push(legit.client)
    await legit.client.connect()
    assert.deepEqual(await legit.client.rpc('bot', { endpoint: 'ping' }), { ok: 'bot' })
    assert.deepEqual(host.connectedDevices(), [victim.deviceId])
    assert.equal(host.status, 'online')
    assert.deepEqual(statuses.slice(statusEventsAtOnline), [], 'the Relay control socket changed state during the flood')
  } finally {
    await closeAll(attackSockets)
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await host.stop()
    await server.close()
  }
})

async function exerciseReadyQuota(mode: 'direct' | 'relay'): Promise<void> {
  const hostIdentity = identity()
  const devices = Array.from({ length: 17 }, () => identity())
  const registry = new DeviceRegistry(devices.map(paired))
  const server = mode === 'relay' ? await startRelayServer() : undefined
  const direct = mode === 'direct'
    ? new DirectHostLink({
      host: '127.0.0.1',
      port: 0,
      identity: hostIdentity,
      admits: (deviceId, key) => registry.admits(deviceId, key),
      authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
      handle: async method => ({ ok: method }),
      maxTunnels: 16,
    })
    : undefined
  const relayHost = mode === 'relay'
    ? new HostLink({
      url: server!.url,
      identity: hostIdentity,
      accessToken: randomToken(),
      admits: (deviceId, key) => registry.admits(deviceId, key),
      authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
      handle: async method => ({ ok: method }),
      maxTunnels: 16,
      retryMs: [50, 100],
    })
    : undefined
  const link = direct ?? relayHost!
  const clients: RpcClient[] = []
  const tokens = new Map(devices.map(device => [device.deviceId, randomToken()]))
  const phoneFor = (index: number, name: string) => connectPhone(direct?.url ?? server!.url, hostIdentity, { name }, devices[index], tokens.get(devices[index].deviceId))
  try {
    link.start()
    await link.waitOnline()
    for (let index = 0; index < 16; index += 1) {
      const phone = phoneFor(index, `Phone ${index}`)
      clients.push(phone.client)
      await phone.client.connect()
    }
    assert.equal(link.connectedDevices().length, 16, `${mode}: first 16 devices did not become ready`)

    const replacement = phoneFor(0, 'Phone 0 replacement')
    clients.push(replacement.client)
    await replacement.client.connect()
    assert.deepEqual(await replacement.client.rpc('bot', { replacement: true }), { ok: 'bot' })
    assert.equal(link.connectedDevices().length, 16, `${mode}: authenticated same-device reconnect must replace, not consume, a ready slot`)

    const seventeenth = phoneFor(16, 'Phone 17')
    clients.push(seventeenth.client)
    await assert.rejects(
      seventeenth.client.connect(),
      (error: unknown) => (error as { code?: unknown }).code === 'HOST_BUSY',
      `${mode}: seventeenth distinct authenticated device was not rejected with HOST_BUSY`,
    )
    assert.equal(link.connectedDevices().includes(devices[16].deviceId), false)
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await link.stop()
    await server?.close()
  }
}

test('ready quota is enforced only after Noise IK authentication and same-device reconnects still replace', async () => {
  await exerciseReadyQuota('direct')
  await exerciseReadyQuota('relay')
})
