import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { PROTOCOL_VERSION, createControlFrame } from '../../../link/src/frames.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'

// A Relay that accepts the socket and then stops answering stands in for the first dial after
// the phone wakes up, while Android is still bringing the app's network back. The transports
// would only give up at their 10 s handshake default, which is exactly the wait the app shows;
// `openLink`'s budget must bound each handshake instead.
class SilentRelay {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  binaryType = 'blob'
  readyState = 0
  readonly sent: string[] = []
  readonly url: string
  private readonly answers: (frame: { type: string }, relay: SilentRelay) => void

  constructor(url: string, answers: (frame: { type: string }, relay: SilentRelay) => void = () => {}) {
    this.url = url
    this.answers = answers
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }

  send(frame: string): void {
    this.sent.push(frame)
    const decoded = JSON.parse(frame) as { type: string }
    this.answers(decoded, this)
  }

  reply(type: string, payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(createControlFrame(type as never, payload)) })
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.()
  }
}

let hooks: ReturnType<typeof registerHooks> | undefined
let openLinkFn: typeof import('../connection.ts').openLink
const realWebSocket = globalThis.WebSocket
const relays: SilentRelay[] = []

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native' || specifier === './team/cloud-auth.ts') {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react-native') {
        return { format: 'module', shortCircuit: true, source: `export const Platform = { OS: 'android', constants: {} }` }
      }
      if (url === 'mock:./team/cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const canSendCloudTokenToRelay = () => false
            export const loadCloudSession = async () => null
            export const resolveRelayTokenIssuer = async () => null
            export const getCloudAccessToken = async () => ''
            export const isAccountAuthError = () => false
            export const invalidateRelayAuthInfo = () => {}
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  openLinkFn = (await import('../connection.ts')).openLink
})

after(() => {
  hooks?.deregister()
  globalThis.WebSocket = realWebSocket
  relays.length = 0
})

const computer: SavedComputer = { server: 'wss://relay.example/v1/link', hostDeviceId: 'host-1', hostKey: 'a'.repeat(43), name: 'PC' }
const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'b'.repeat(43), privateKey: 'c'.repeat(43), accessToken: 'd'.repeat(43) }

function withSilentRelay(answers?: (frame: { type: string }, relay: SilentRelay) => void): void {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class extends SilentRelay {
    constructor(url: string) {
      super(url, (frame, relay) => answers?.(frame, relay))
      relays.push(this)
    }
  } as unknown as typeof WebSocket
}

test('openLink gives up on a silent Server after the handshake budget, not the 10 s default', async () => {
  withSilentRelay()
  const started = Date.now()
  await assert.rejects(
    openLinkFn(computer, identity, undefined, { handshakeTimeoutMs: 120 }),
    (error: { code?: string }) => error.code === 'SERVER_UNREACHABLE',
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1_500, `gave up after ${elapsed}ms`)
})

test('openLink bounds the encrypted handshake too', async () => {
  withSilentRelay((frame, relay) => {
    if (frame.type === 'hello') {
      relay.reply('hello.ack', {
        protocol: PROTOCOL_VERSION,
        serverVersion: 'test-server',
        connectionSessionId: 'session-1',
        heartbeatIntervalMs: 25_000,
        maxControlFrameBytes: 512 * 1024,
        maxRelayFrameBytes: 1024 * 1024,
        capabilities: ['transport.relay'],
      })
    } else if (frame.type === 'connect.request') {
      relay.reply('connect.accepted', { connectionId: 'connection-1' })
    }
  })
  const started = Date.now()
  await assert.rejects(
    openLinkFn(computer, identity, undefined, { handshakeTimeoutMs: 120 }),
    /secure handshake timed out/,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1_500, `gave up after ${elapsed}ms`)
  // The encrypted handshake step 1 did leave the phone, so the wait was the host, not the Relay.
  assert.ok(relays.at(-1)?.sent.some(frame => JSON.parse(frame).type === 'secure.handshake'))
})
