// Phone link: the computer's end of the DS Bot phone app. A paired phone calls the same
// api/bot endpoints as this window, end to end encrypted through a Relay Server that only
// forwards (link/). The computer only connects out, so it needs no open port.
//
// phone.json keeps this computer's identity key, its Server token and the paired phones.
// Only the dsh that owns the team runs the link: two would push each other off the Server.
import { lookup as dnsLookup } from 'node:dns/promises'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  DeviceRegistry,
  HostLink,
  LINK_PATH,
  deviceIdFor,
  generateKeyPair,
  isPublicIpAddress,
  isUrgentNoticeKind,
  isValidPushEndpoint,
  pairingUri,
  randomToken,
  sealPushEnvelope,
  withBinary,
} from '../../link.js'
import { BROWSER_ALLOWED } from '../shared/browser-endpoints.js'
import {
  DEFAULT_CLOUD_AUTH_ISSUER,
  canSendCloudTokenToRelay,
  isOfficialRelayUrl,
  isRelayTrustedForIssuer,
  normalizeStrictIssuer,
  relayAuthInfoUrl,
} from '../shared/cloud-auth-issuer.js'
import { computerOnlyError, unclassifiedRemoteError } from '../shared/remote-endpoints.js'

const RAW_BYTES = Symbol.for('dsbot.host.rawBytes')

const FILE = 'phone.json'
const SERVER = /^wss?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/i
const AUTH_INFO_CACHE_MS = 30_000
const AUTH_INFO_TIMEOUT_MS = 5_000
const MAX_PUSH_QUEUE = 16
const PUSH_TIMEOUT_MS = 5_000
const PUSH_TEXT_MAX_BYTES = 600
const PUSH_NAME_MAX_BYTES = 120
const PUSH_HOST_MAX_BYTES = 80
export const DEFAULT_SERVER = `wss://relay.dsbot.app${LINK_PATH}`
export { BROWSER_ALLOWED, canSendCloudTokenToRelay, isRelayTrustedForIssuer, relayAuthInfoUrl }

async function fetchIssuerTrustedRelays(authIssuer, { fetchFn = fetch, cache, now = () => Date.now() } = {}) {
  const key = `trusted:${authIssuer}`
  if (cache) {
    const cached = cache.get(key)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.relays
  }
  try {
    const res = await fetchFn(`${authIssuer}/v1/providers`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const relays = Array.isArray(json?.trustedRelays)
        ? json.trustedRelays.map(entry => normalizeStrictIssuer(entry)).filter(Boolean)
        : []
      cache?.set(key, { at: now(), relays })
      return relays
    }
  } catch { /* fail closed: no extra trusted relays */ }
  return []
}

export async function resolveRelayCloudIssuer(rawUrl, { fetchFn = fetch, bypassCache = false, cache, now = () => Date.now(), sessionIssuer } = {}) {
  const infoUrl = relayAuthInfoUrl(rawUrl)
  if (!infoUrl) return null
  const normalizedSession = sessionIssuer !== undefined ? normalizeStrictIssuer(sessionIssuer) : null
  if (sessionIssuer !== undefined && normalizedSession === null) return null
  const cacheKey = normalizedSession ? `${infoUrl}|${normalizedSession}` : infoUrl
  if (!bypassCache && cache) {
    const cached = cache.get(cacheKey)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.issuer
  }
  try {
    const res = await fetchFn(infoUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const mode = json?.authMode === 'required' || json?.authMode === 'optional' ? json.authMode : 'off'
      const advertisedIssuer = mode === 'off' ? null : normalizeStrictIssuer(json?.authIssuer)
      let trustedIssuer = null
      if (advertisedIssuer !== null && (normalizedSession === null || advertisedIssuer === normalizedSession)) {
        if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer)) {
          trustedIssuer = advertisedIssuer
        } else {
          // Relay claims an issuer on a different origin/host: verify directly with the
          // authoritative issuer's /v1/providers trustedRelays list before trusting it.
          const relays = await fetchIssuerTrustedRelays(advertisedIssuer, { fetchFn, cache, now })
          if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer, relays)) {
            trustedIssuer = advertisedIssuer
          }
        }
      }
      cache?.set(cacheKey, { at: now(), issuer: trustedIssuer })
      return trustedIssuer
    }
  } catch { /* fall through to fail-closed / official-relay fallback */ }
  if (isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)) {
    return DEFAULT_CLOUD_AUTH_ISSUER
  }
  return null
}

function trimUtf8(value, maxBytes) {
  const str = String(value ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let used = 0
  for (const ch of str) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    out += ch
    used += bytes
  }
  return out
}

export async function resolveVerifiedPushAddresses(hostname, lookupFn = dnsLookup) {
  const entries = await lookupFn(hostname, { all: true, verbatim: true })
  if (!Array.isArray(entries) || entries.length === 0) return []
  if (!entries.every(entry => isPublicIpAddress(entry.address))) {
    throw new Error('Push endpoint resolved to a non-public address')
  }
  return entries.map(({ address, family }) => ({ address, family }))
}

async function postUnifiedPush(endpoint, bodyText, urgency, signal, allowLoopbackHttp, lookupFn = dnsLookup) {
  if (!isValidPushEndpoint(endpoint, { allowLoopbackHttp })) return { status: 0 }
  const parsed = new URL(endpoint)
  const isLoopbackTest = allowLoopbackHttp && parsed.protocol === 'http:'
  const hostBare = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname
  let resolvedList
  if (isLoopbackTest) {
    resolvedList = [{ address: hostBare === 'localhost' ? '127.0.0.1' : hostBare, family: hostBare.includes(':') ? 6 : 4 }]
  } else {
    resolvedList = await resolveVerifiedPushAddresses(hostBare, lookupFn)
    if (resolvedList.length === 0) return { status: 0 }
  }

  const body = Buffer.from(bodyText, 'utf8')
  const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  const combined = AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)])
  return new Promise((resolve, reject) => {
    if (combined.aborted) { reject(new Error('Push aborted')); return }
    const req = transport(parsed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        ttl: '86400',
        urgency,
      },
      // Return every verified public IP when Node requests `{ all: true }` so Happy Eyeballs
      // can fall back from IPv6 to IPv4 on dual-stack hosts without risking DNS rebinding.
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') { opts(null, resolvedList[0].address, resolvedList[0].family); return }
        if (opts && opts.all) { cb(null, resolvedList.map(entry => ({ ...entry }))); return }
        cb(null, resolvedList[0].address, resolvedList[0].family)
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve({ status })
      }
      res.resume()
      res.once('end', done)
      res.once('close', done)
      res.once('error', done)
    })
    const onAbort = () => { req.destroy(new Error('Push aborted')) }
    combined.addEventListener('abort', onAbort, { once: true })
    req.once('close', () => combined.removeEventListener('abort', onAbort))
    req.once('error', reject)
    req.end(body)
  })
}

export function remoteAccessError(device, endpoint) {
  if (device === undefined) return { code: 'bot/refused', message: 'This device is not paired', details: {} }
  // Pairing, Session logs and external API tokens had their own messages before the
  // classification moved into shared/remote-endpoints.js; browsers keep seeing them.
  if (endpoint.startsWith('phone-') || endpoint.startsWith('session-') || endpoint.startsWith('api-')) return computerOnlyError(endpoint)
  if (device.kind !== 'phone' && !BROWSER_ALLOWED.has(endpoint)) {
    return { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
  }
  return computerOnlyError(endpoint) ?? unclassifiedRemoteError(endpoint)
}

// A browser may not open DSH Agent chats, so it may not read their media or answer their approvals either.
const AGENT_MEDIA = new Set(['image', 'file-download', 'markdown-image'])
const BROWSER_DENIED = { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function remoteState(state, { browser = false } = {}) {
  if (!state || typeof state !== 'object') return state
  let next = state
  if (Object.hasOwn(next, 'userQuestions') || Object.hasOwn(next, 'sessionQueues') || Object.hasOwn(next, 'cloudAuth')) {
    next = { ...next }
    delete next.userQuestions
    delete next.sessionQueues
    delete next.cloudAuth
  }
  if (next.phone && Object.hasOwn(next.phone, 'pairing')) {
    const phone = { ...next.phone }
    delete phone.pairing
    next = { ...next, phone }
  }
  if (Array.isArray(next.work?.approvals)) {
    let changed = false
    const approvals = []
    for (const entry of next.work.approvals) {
      if (browser && entry?.botId === undefined) {
        changed = true
        continue
      }
      if (entry && Object.hasOwn(entry, 'alwaysAllow')) {
        const { alwaysAllow: _, ...rest } = entry
        approvals.push(rest)
        changed = true
      } else {
        approvals.push(entry)
      }
    }
    if (changed) {
      next = { ...next, work: { ...next.work, approvals } }
    }
  }
  return next
}

function remoteFolders(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'data')) return value
  const copy = { ...value }
  delete copy.data
  return copy
}

export function install(rt, { fetchFn } = {}) {
  const path = join(rt.home, FILE)
  let data
  let registry
  let link = null
  let feedUntap = null
  let linkServer
  let serve = null
  let pairing = null
  let blocked
  let readyCount = 0
  const pushQueues = new Map()
  const pushDraining = new Set()
  let pushAbort = new AbortController()
  // In-memory version of each device's push registration, deviceId → { version, endpoint }.
  // A push delivery to a rotated-away endpoint can finish after the phone registered its
  // new one, so a 404/410 only evicts when the live registration still is the version the
  // request went out with. Kept out of phone.json: a registration loaded from disk lazily
  // gets the next version on first use, which is fine because nothing older is in flight.
  const pushRegistrations = new Map()
  let pushVersionCounter = 0

  const pushVersionFor = (device) => {
    const known = pushRegistrations.get(device.deviceId)
    if (known !== undefined && known.endpoint === device.push.endpoint) return known
    const fresh = { version: ++pushVersionCounter, endpoint: device.push.endpoint }
    pushRegistrations.set(device.deviceId, fresh)
    return fresh
  }

  const hasPushDevices = () => registry?.list().some(entry => entry.kind === 'phone' && entry.push !== undefined) === true

  const clearPushQueue = (deviceId) => {
    pushQueues.delete(deviceId)
  }

  const deliverPush = async (device, notice, urgency, signal) => {
    const registration = device.push
    const sentWith = registration === undefined ? undefined : pushVersionFor(device)
    const hostIdentity = identity()
    const boot = rt.noticeCursor?.()?.boot
    const compactNotice = {
      ...notice,
      name: trimUtf8(notice.name, PUSH_NAME_MAX_BYTES),
      text: trimUtf8(notice.text, PUSH_TEXT_MAX_BYTES),
      ...(notice.title !== undefined ? { title: trimUtf8(notice.title, PUSH_NAME_MAX_BYTES) } : {}),
    }
    const envelope = sealPushEnvelope(hostIdentity.privateKey, hostIdentity.publicKey, device.identityKey, {
      hostName: trimUtf8(hostname(), PUSH_HOST_MAX_BYTES),
      ...(typeof boot === 'string' ? { boot } : {}),
      notice: compactNotice,
    })
    if (registration?.kind === 'unifiedpush') {
      const bodyText = JSON.stringify(envelope)
      let status = 0
      if (typeof rt.pushFetch === 'function') {
        const response = await rt.pushFetch(registration.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ttl: '86400', urgency },
          body: bodyText,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
        })
        status = response.status
        await response.body?.cancel?.().catch(() => {})
      } else {
        const res = await postUnifiedPush(
          registration.endpoint,
          bodyText,
          urgency,
          signal,
          rt.pushAllowLoopbackHttp === true,
          rt.pushLookup ?? dnsLookup,
        )
        status = res.status
      }
      if (status === 404 || status === 410) {
        // The endpoint answered Gone, but this delivery may have started before the phone
        // rotated or dropped its subscription: a newer registration must survive the late
        // answer. Evict only when the live registration still is the version and endpoint
        // this request went out with, and leave the queue alone when it is not.
        const current = registry?.list().find(entry => entry.deviceId === device.deviceId)
        const live = current?.push === undefined ? undefined : pushRegistrations.get(device.deviceId)
        if (live !== undefined && live.version === sentWith.version && live.endpoint === sentWith.endpoint && current.push.endpoint === sentWith.endpoint) {
          registry?.setPush(device.deviceId, undefined)
          pushRegistrations.delete(device.deviceId)
          clearPushQueue(device.deviceId)
          reconcileFeed()
        }
      }
    }
  }

  const drainPushQueue = (deviceId) => {
    if (pushDraining.has(deviceId)) return
    pushDraining.add(deviceId)
    void (async () => {
      try {
        while (true) {
          const queue = pushQueues.get(deviceId)
          if (!queue || queue.length === 0) {
            pushQueues.delete(deviceId)
            return
          }
          const item = queue.shift()
          const current = registry?.list().find(entry => entry.deviceId === deviceId)
          if (current?.push === undefined || link === null) {
            pushQueues.delete(deviceId)
            return
          }
          const connectedNow = new Set(link.connectedDevices())
          if (connectedNow.has(deviceId)) continue
          try {
            await deliverPush(current, item.notice, item.urgency, pushAbort.signal)
          } catch {
            /* offline push is best-effort; notices endpoint catches up on reconnect */
          }
        }
      } finally {
        pushDraining.delete(deviceId)
      }
    })()
  }

  const enqueueOfflinePushes = (notice) => {
    if (link === null || notice === null || typeof notice !== 'object') return
    const connectedNow = new Set(link.connectedDevices())
    const urgency = isUrgentNoticeKind(notice.kind) ? 'high' : 'normal'
    for (const device of registry?.list() ?? []) {
      if (device.kind !== 'phone' || device.push === undefined || connectedNow.has(device.deviceId)) continue
      let queue = pushQueues.get(device.deviceId)
      if (queue === undefined) {
        queue = []
        pushQueues.set(device.deviceId, queue)
      }
      if (queue.length >= MAX_PUSH_QUEUE) {
        const dropIndex = queue.findIndex(entry => entry.urgency !== 'high')
        queue.splice(dropIndex >= 0 ? dropIndex : 0, 1)
      }
      queue.push({ notice, urgency })
      drainPushQueue(device.deviceId)
    }
  }

  const reconcileFeed = () => {
    const running = link
    const wantFeed = running !== null && (readyCount > 0 || hasPushDevices())
    if (wantFeed && feedUntap === null) {
      feedUntap = rt.feedTap((event, payload) => {
        if (event === 'terminal' || event === 'terminal-exit' || event === 'jobs' || event === 'workspace-changed') return
        if (readyCount > 0) {
          if (event === 'live') {
            running.emit(event, remoteState(payload, { browser: true }), (targetDeviceId) => {
              const target = registry.list().find(entry => entry.deviceId === targetDeviceId)
              return remoteState(payload, { browser: target?.kind !== 'phone' })
            })
          } else {
            running.emit(event, payload)
          }
        }
        if (event === 'notice') enqueueOfflinePushes(payload)
      })
    } else if (!wantFeed && feedUntap !== null) {
      feedUntap()
      feedUntap = null
    }
  }

  const read = () => {
    if (data !== undefined) return data
    try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { data = {} }
    if (!Array.isArray(data.devices)) data.devices = []
    registry = new DeviceRegistry(data.devices, (devices) => { data.devices = devices; write() })
    return data
  }
  const write = () => {
    mkdirSync(rt.home, { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, path)
  }
  // An empty address means the DS Bot relay; a user's own Server replaces it.
  const serverUrl = () => data.server || DEFAULT_SERVER
  const identity = () => {
    const keys = data.identity
    try {
      if (keys && deviceIdFor(keys.publicKey) === keys.deviceId && typeof keys.privateKey === 'string' && typeof data.accessToken === 'string') return keys
    } catch { /* a broken key is made again */ }
    const fresh = generateKeyPair()
    data.identity = { deviceId: deviceIdFor(fresh.publicKey), ...fresh }
    data.accessToken = randomToken()
    data.devices = []
    registry = new DeviceRegistry([], (devices) => { data.devices = devices; write() })
    write()
    return data.identity
  }

  // A phone may call every endpoint but these: pairing stays on the computer.
  // When the call carries `state` (the payload the phone would send `state`) and
  // it moved the team, the reply carries the new state too — one round trip
  // through the relay instead of waiting for the revision event and a read.
  const agentApprovalDenied = (endpoint, payload) => {
    if (endpoint !== 'approval-answer') return false
    const id = String(payload?.id ?? '')
    if (id === '') return false
    const entry = rt.approvalById?.(id) ?? rt.approvalsView?.()?.find(item => item.id === id)
    return entry !== undefined && (entry.botId === undefined || rt.agentOf?.(entry.sessionId) !== undefined || rt.agentOf?.(entry.ownerSessionId) !== undefined)
  }
  const hasParentArg = payload => payload?.parent !== undefined && payload?.parent !== null && String(payload.parent).trim() !== ''
  const agentAccessError = (device, endpoint, payload) => {
    if (endpoint === 'approval-answer' && payload?.choice === 'always') {
      return { code: 'bot/refused', message: 'Always allow is available on the computer', details: {} }
    }
    if (endpoint === 'computer-app-answer' && payload?.answer === 'full') {
      return { code: 'bot/refused', message: 'Full access is available on the computer', details: {} }
    }
    if (endpoint === 'image' && hasParentArg(payload)) {
      return device.kind !== 'phone'
        ? BROWSER_DENIED
        : { code: 'bot/refused', message: 'Session logs are read on the computer', details: {} }
    }
    if (device.kind !== 'phone'
      && ((AGENT_MEDIA.has(endpoint) && (
        rt.agentOf?.(String(payload?.sessionId ?? '')) !== undefined
        || rt.agentOf?.(String(payload?.parent ?? '')) !== undefined
      ))
        || agentApprovalDenied(endpoint, payload))) {
      return BROWSER_DENIED
    }
    return undefined
  }
  const callBot = async (params, signal, deviceId, { binary, supportsBinary = false } = {}) => {
    const endpoint = String(params?.endpoint ?? '')
    // Fail closed if the calling device is missing, unknown, or was revoked.
    const device = typeof deviceId === 'string' && deviceId !== ''
      ? registry.list().find(entry => entry.deviceId === deviceId)
      : undefined
    const denied = remoteAccessError(device, endpoint) ?? agentAccessError(device, endpoint, params?.payload)
    if (denied !== undefined) return { ok: false, error: denied }
    const browser = device.kind !== 'phone'
    if (endpoint === 'push-register') {
      const payload = params?.payload ?? {}
      if (payload?.kind !== 'unifiedpush') {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push kind must be unifiedpush', details: {} } }
      }
      if (!isValidPushEndpoint(payload?.endpoint, { allowLoopbackHttp: rt.pushAllowLoopbackHttp === true })) {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push endpoint must be a valid https:// URL', details: {} } }
      }
      registry.setPush(device.deviceId, { kind: 'unifiedpush', endpoint: payload.endpoint, updatedAt: Date.now() })
      pushRegistrations.set(device.deviceId, { version: ++pushVersionCounter, endpoint: payload.endpoint })
      reconcileFeed()
      // Notices queued before this registration may have been waiting on a delivery that
      // the old endpoint never finished; the new endpoint can carry them now.
      drainPushQueue(device.deviceId)
      return { ok: true, value: { registered: true, kind: 'unifiedpush' } }
    }
    if (endpoint === 'push-unregister') {
      registry.setPush(device.deviceId, undefined)
      pushRegistrations.delete(device.deviceId)
      clearPushQueue(device.deviceId)
      reconcileFeed()
      return { ok: true, value: { registered: false } }
    }
    const wanted = params?.state !== null && typeof params?.state === 'object' && !Array.isArray(params.state) ? params.state : undefined
    const before = rt.state.revision
    const answer = await serve(endpoint, params?.payload ?? null, signal, {
      deviceId: device.deviceId,
      ...(binary !== undefined ? { binary } : {}),
      supportsBinary,
    })
    const result = endpoint === 'state' && answer?.ok === true
      ? { ...answer, value: remoteState(answer.value, { browser }) }
      : endpoint === 'folders' && answer?.ok === true
        ? { ...answer, value: remoteFolders(answer.value) }
        : answer
    const rawBytes = supportsBinary && result?.ok === true && result.value?.[RAW_BYTES] instanceof Uint8Array
      ? result.value[RAW_BYTES]
      : undefined
    const wrap = (payload) => (rawBytes !== undefined ? withBinary(payload, rawBytes) : payload)
    if (wanted === undefined || result?.ok !== true || rt.state.revision === before) return wrap(result)
    const state = await serve('state', wanted, signal, { deviceId: device.deviceId }).then(answer => (answer?.ok === true ? answer.value : undefined), () => undefined)
    return wrap(state === undefined ? result : { ...result, state: remoteState(state, { browser }) })
  }

  const authInfoCache = new Map()
  const stop = () => {
    const running = link
    link = null
    readyCount = 0
    pushAbort.abort()
    pushAbort = new AbortController()
    pushQueues.clear()
    feedUntap?.()
    feedUntap = null
    return running?.stop()
  }
  const reconcile = () => {
    read()
    blocked = !data.on ? undefined
      : rt.readOnly() !== undefined ? 'Another dsh has this Bot team open, so phones connect to that one'
        : typeof WebSocket !== 'function' ? 'This dsh runs on a Node without WebSocket'
          : undefined
    const want = data.on === true && serve !== null && blocked === undefined
    if (link !== null && (!want || linkServer !== serverUrl())) void stop()
    if (!want || link !== null) return
    const targetServer = serverUrl()
    const allowCloudToken = canSendCloudTokenToRelay(targetServer)
    link = new HostLink({
      url: targetServer,
      identity: identity(),
      accessToken: data.accessToken,
      ...(allowCloudToken ? {
        getAccountToken: async (opts) => {
          const view = rt.cloudAuthView?.()
          if (!view?.signedIn || !view.issuer) return undefined
          const expectedIssuer = await resolveRelayCloudIssuer(targetServer, {
            fetchFn: fetchFn ?? fetch,
            bypassCache: opts?.forceRefresh === true,
            cache: authInfoCache,
            sessionIssuer: view.issuer,
          })
          if (!expectedIssuer || expectedIssuer !== view.issuer) return undefined
          return rt.cloudAuthToken?.({ ...opts, issuer: expectedIssuer })
        },
      } : {}),
      onAuthError: () => {
        authInfoCache.clear()
        rt.notifyLive?.()
      },
      name: hostname(),
      admits: (deviceId, key) => registry.admits(deviceId, key),
      authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
      handle: (method, params, request) => method === 'bot'
        ? callBot(params, request.signal, request.deviceId, { binary: request.binary, supportsBinary: request.supportsBinary === true })
        : Promise.reject(Object.assign(new Error(`Unknown method ${method}`), { code: 'METHOD_NOT_FOUND' })),
      // Feed events ride the link while a phone is connected, and also when an
      // offline phone has an E2E push subscription registered.
      onReadyCount: count => {
        readyCount = count
        reconcileFeed()
      },
      onStatus: () => { rt.notifyLive?.() },
    })
    linkServer = serverUrl()
    link.start()
    reconcileFeed()
  }

  rt.phoneOnCloudAuthChanged = () => {
    authInfoCache.clear()
    if (link === null) return
    // Tear down and immediately reconnect whether signing in, switching accounts,
    // or signing out so optional-mode sessions upgrade/downgrade and mid-handshake
    // attempts never stall behind backoff.
    link.reconnectNow()
  }

  rt.phoneView = () => {
    reconcile()
    if (pairing !== null && !registry.pairingOpen()) pairing = null
    const connected = new Set(link?.connectedDevices() ?? [])
    const authError = link?.authError
    const authRequired = authError === 'ACCOUNT_AUTH_REQUIRED' || authError === 'ACCOUNT_AUTH_INVALID'
    const reason = blocked ?? link?.error
    return {
      server: serverUrl(),
      on: data.on === true,
      status: link?.status ?? 'off',
      ...(authRequired ? { authRequired: true } : {}),
      ...(authError ? { authError } : {}),
      ...(reason === undefined ? {} : { error: reason }),
      phones: registry.list().map(({ deviceId, name, pairedAt, kind, push }) => ({
        id: deviceId,
        name,
        pairedAt,
        kind,
        connected: connected.has(deviceId),
        ...(push !== undefined ? { push: { kind: push.kind } } : {}),
      })),
      pairing,
    }
  }

  rt.phoneEndpoint = async (endpoint, body) => {
    read()
    switch (endpoint) {
      case 'phone-set': {
        if (body.server !== undefined) {
          const entered = String(body.server).trim().replace(/\/+$/, '')
          if (entered !== '' && !SERVER.test(entered)) throw invalid('The Server address must start with ws:// or wss://')
          // A bare host means this relay; the Server only serves LINK_PATH.
          const server = entered !== '' && new URL(entered).pathname === '/' ? entered + LINK_PATH : entered
          data.server = server
          pairing = null
          registry?.closePairing()
        }
        if (body.on !== undefined) data.on = body.on === true
        identity()
        write()
        break
      }
      case 'phone-pair': {
        reconcile()
        if (link === null) throw invalid(blocked ?? 'Turn on phone access first')
        const { code, browserCode, expiresAt } = registry.openPairing()
        const offer = { server: serverUrl(), hostDeviceId: data.identity.deviceId, hostKey: data.identity.publicKey, name: hostname() }
        pairing = { uri: pairingUri({ ...offer, code }), browserUri: pairingUri({ ...offer, code: browserCode, device: 'browser' }), expiresAt }
        break
      }
      case 'phone-pair-cancel':
        registry.closePairing()
        pairing = null
        break
      case 'phone-remove': {
        const id = String(body.id ?? '')
        if (!registry.revoke(id)) throw invalid('This phone is not paired')
        pushRegistrations.delete(id)
        clearPushQueue(id)
        link?.disconnect(id)
        reconcileFeed()
        break
      }
      default:
        throw invalid(`Unknown endpoint ${endpoint}`)
    }
    return rt.phoneView()
  }

  // channel.js hands over its endpoint handler once it has one.
  rt.phoneServe = (handle) => {
    serve = handle
    rt.ctx.effect(() => {
      void rt.load().then(reconcile, () => {})
      return () => stop()
    }, 'ds-bot: phone link')
  }
}
