// The connector gateway: one local HTTP server inside the plugin process. Every
// remote connector's mcp-client mounts `http://127.0.0.1:<port>/c/<id>` with a
// random per-process nonce, so no real credential ever reaches the mcp-client
// config. The gateway adds the credential here and streams the answer back.
// When a connector's read-only switch is on, tools/list answers are filtered to
// readOnlyHint tools and write tools/call is refused locally.
import { constants as bufferConstants } from 'node:buffer'
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

// Loaded on the first call, not with this file, so that undici's own start-up (it installs a
// default global dispatcher when none exists) happens after the launcher's proxy policy.
let undici
const loadUndici = () => undici ??= import('undici')

const FORWARD_HEADERS = ['mcp-session-id', 'mcp-protocol-version', 'last-event-id', 'accept', 'content-type']
const RETURN_HEADERS = ['content-type', 'mcp-session-id', 'mcp-protocol-version']
const RETRYABLE = new Set(['GET', 'POST', 'DELETE'])

const nonceMatches = (header, nonce) => {
  const given = /^Bearer\s+(.+)$/i.exec(String(header ?? ''))?.[1] ?? ''
  const a = Buffer.from(given)
  const b = Buffer.from(nonce)
  return a.length === b.length && timingSafeEqual(a, b)
}

const sseMessage = (body) => {
  // Pull the JSON-RPC payload out of an SSE body (one or more event frames).
  const frames = []
  for (const block of String(body).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (data !== '') frames.push(data)
  }
  return frames.length === 1 ? frames[0] : null
}

// Upstreams are https; loopback HTTP is allowed for local custom servers. The
// address is judged by parsing it, never by a prefix match: a prefix regex
// passes `http://localhost.evil.com` or `http://127.evil.com` as loopback and
// `http://127.0.0.1:8080@evil.com` as loopback while its host is evil.com.
// WHATWG parsing normalizes every other spelling of the same address
// (127.1, 0x7f000001, [0:0:0:0:0:0:0:1]) to its canonical form, so the parsed
// hostname is the only thing to test.
const loopbackHost = (parsed) => {
  const host = parsed.hostname
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true
  return isIP(host) === 4 && host.startsWith('127.')
}

const allowedUrl = (parsed) => parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopbackHost(parsed))

export const loopbackHttp = (url) => {
  let parsed
  try { parsed = new URL(String(url)) } catch { return false }
  return parsed.protocol === 'http:' && loopbackHost(parsed)
}

// The one rule every connector address passes before it is stored or spoken to:
// https, or plain http strictly to a loopback host.
export const isAllowedConnectorUrl = (url) => {
  let parsed
  try { parsed = new URL(String(url)) } catch { return false }
  return allowedUrl(parsed)
}

// tools/list answers are buffered whole so annotations can be read and filtered;
// without a cap a hostile or broken upstream exhausts host memory. 16 MiB is far
// beyond any real tool list; gateways in tests pass a small override.
export const DEFAULT_MAX_TOOLS_LIST_BYTES = 16 * 1024 * 1024

// A stream that outgrew its cap ends with this typed error.
export class ResponseTooLargeError extends Error {
  constructor(maxBytes) {
    super(`response exceeded ${maxBytes} bytes`)
    this.name = 'ResponseTooLargeError'
    this.code = 'RESPONSE_TOO_LARGE'
  }
}

// A stored connector address that must not be spoken to: neither https nor
// strict loopback http. The failure is in the connector's configuration, not
// upstream, so the answer carries the address message instead of the generic one.
class ConnectorUrlError extends Error {
  constructor() {
    super('connector address must be https')
    this.name = 'ConnectorUrlError'
    this.code = 'CONNECTOR_URL_NOT_ALLOWED'
  }
}

// Buffered bodies are copied into fixed-size slabs instead of retaining the
// incoming chunks: an HTTP/1 chunk can be a small view into a much larger
// receive buffer, so retaining it would pin memory far above the cap.
const SLAB_BYTES = 64 * 1024

const readAll = (stream, maxBytes) => new Promise((resolve, reject) => {
  if (stream.errored) { reject(stream.errored); return }
  const slabs = []
  let slab = null
  let slabOffset = 0
  let total = 0
  const cleanup = () => {
    stream.off('data', onData)
    stream.off('end', onEnd)
    stream.off('error', onError)
    slab = null
    slabs.length = 0
  }
  const onData = (chunk) => {
    const source = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const len = source.length
    // Bytes are measured before anything is allocated or copied, so memory never
    // exceeds the cap plus the slabs already accepted.
    if (maxBytes !== undefined && len > maxBytes - total) {
      cleanup()
      stream.destroy()
      reject(new ResponseTooLargeError(maxBytes))
      return
    }
    let srcOffset = 0
    while (srcOffset < len) {
      if (slab === null) {
        slab = Buffer.allocUnsafe(maxBytes === undefined ? SLAB_BYTES : Math.min(SLAB_BYTES, maxBytes - total))
        slabOffset = 0
        slabs.push(slab)
      }
      const copyLen = Math.min(slab.length - slabOffset, len - srcOffset)
      source.copy(slab, slabOffset, srcOffset, srcOffset + copyLen)
      slabOffset += copyLen
      srcOffset += copyLen
      total += copyLen
      if (slabOffset >= slab.length) slab = null
    }
  }
  const onEnd = () => {
    try {
      // The last slab can be part-filled; the explicit length keeps concat to the
      // copied bytes (the copies above already carry multi-byte UTF-8 across the
      // slab boundary: concat joins the slabs back into one unbroken buffer).
      const out = Buffer.concat(slabs, total)
      cleanup()
      resolve(out)
    } catch (error) {
      cleanup()
      reject(error)
    }
  }
  const onError = (error) => { cleanup(); reject(error) }
  stream.on('data', onData)
  stream.on('end', onEnd)
  stream.on('error', onError)
})

const badGateway = (res, message = 'connector upstream failed') => {
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(502, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: message }))
}

// A broken tools/list cap must not weaken the protection: anything that is not a
// positive safe integer within what can still decode to a string falls back to the
// default. The 256 MiB ceiling keeps `toString('utf8')` below MAX_STRING_LENGTH.
const validMaxToolsListBytes = (value) => (
  Number.isSafeInteger(value) && value > 0 && value <= Math.min(bufferConstants.MAX_STRING_LENGTH, 256 * 1024 * 1024)
    ? value
    : DEFAULT_MAX_TOOLS_LIST_BYTES
)

export function createGateway({ credential, readOnly, onUnauthorized, sessionRecovery, maxToolsListBytes = DEFAULT_MAX_TOOLS_LIST_BYTES, log = () => {} }) {
  maxToolsListBytes = validMaxToolsListBytes(maxToolsListBytes)
  const nonce = randomBytes(24).toString('base64url')
  let server = null
  let port = 0
  // Tool annotations seen in tools/list answers, per connector, for read-only checks.
  const annotations = new Map()
  const sessions = new Map()
  const active = new Set()

  const toolReadOnly = (id, name) => {
    const flags = annotations.get(id)
    return flags?.get(name) === true
  }

  // Marks annotations from a tools/list result, and filters it when read-only.
  const processList = (id, result, filtered) => {
    const tools = Array.isArray(result?.result?.tools) ? result.result.tools : null
    if (tools === null) return result
    let flags = annotations.get(id)
    if (flags === undefined) annotations.set(id, flags = new Map())
    for (const tool of tools) flags.set(tool.name, tool.annotations?.readOnlyHint === true)
    if (!filtered) return result
    return { ...result, result: { ...result.result, tools: tools.filter(tool => tool.annotations?.readOnlyHint === true) } }
  }

  const refuseCall = (id, rpc) => ({
    jsonrpc: '2.0',
    id: rpc?.id ?? null,
    error: { code: -32600, message: `The ${id} connector is read-only: this tool can change things, so it is off. Turn off the read-only switch in Settings → Connectors to use it.` },
  })

  // A 401 that survives the refresh: answer the JSON-RPC request with a reason
  // the Bot can act on, instead of an empty HTTP error.
  const signInAgain = (id, body, upstream, res) => {
    let rpc
    try { rpc = JSON.parse(body?.toString('utf8') ?? '') } catch { return false }
    if (rpc === null || typeof rpc !== 'object' || Array.isArray(rpc) || rpc.id === undefined) return false
    upstream.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      jsonrpc: '2.0', id: rpc.id,
      error: { code: -32001, message: `The ${id} connector needs sign-in again. Call request_connector with id ${id} so the user can sign in, or ask them to sign in under Settings → Connectors.` },
    }))
    return true
  }

  // undici's own `request`, which takes the process-wide dispatcher the launcher installed, so the
  // proxy policy applies and this file holds no proxy code. `fetch` would do the same but ties
  // every call to undici's 300 s header and idle limits, and an MCP stream may stay quiet for far
  // longer; `request` takes its limits per call, and both are off here. It also sends only the
  // headers named here, and does not follow a redirect (the server's answer, not something to
  // follow with the credential attached). It would speak HTTP/2 to a server that offers it; the
  // old client spoke HTTP/1.1 only, so that is kept. The answer is a stream and is never buffered
  // here. `signal` ends the call when the client leaves.
  async function sendUpstream(id, entry, method, path, headers, body, signal) {
    // Every attempt validates the exact address it is about to speak to, the
    // retry after a 401 refresh included: a refreshed credential with an address
    // that is neither https nor loopback never leaves the process, and the
    // request is built only from this validated object.
    let target
    try { target = new URL(String(entry.url)) } catch { target = null }
    if (target === null || !allowedUrl(target)) throw new ConnectorUrlError()
    const { request } = await loadUndici()
    const suffix = new URL(path, 'http://x')
    if (suffix.pathname !== '/') {
      target.pathname = `${target.pathname.replace(/\/$/, '')}/${suffix.pathname.replace(/^\//, '')}`
    }
    for (const [key, value] of suffix.searchParams) target.searchParams.append(key, value)
    const outgoing = { ...entry.headers }
    for (const name of FORWARD_HEADERS) if (headers[name] !== undefined) outgoing[name] = headers[name]
    // An address that carries credentials becomes Basic auth, unless an Authorization header is
    // already set, and is cleaned of them so a failure never repeats them in the log.
    if (target.username !== '' || target.password !== '') {
      if (!Object.keys(outgoing).some(name => name.toLowerCase() === 'authorization')) {
        outgoing.authorization = `Basic ${Buffer.from(`${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`).toString('base64')}`
      }
      target.username = ''
      target.password = ''
    }
    const response = await request(target, { method, headers: outgoing, body, signal, headersTimeout: 0, bodyTimeout: 0, allowH2: false })
    const upstream = response.body
    // This listener must exist before refresh awaits: the response can fail
    // before the handler starts consuming it.
    upstream.on('error', () => {})
    upstream.statusCode = response.statusCode
    upstream.headers = response.headers
    // GET 405 is the normal answer from servers without a standalone stream.
    if (upstream.statusCode >= 400 && !(method === 'GET' && upstream.statusCode === 405)) log('ds-bot: connector %s upstream %s HTTP %s (session: %s)', id, method, upstream.statusCode, headers['mcp-session-id'] !== undefined)
    return upstream
  }

  async function handle(id, req, res) {
    const entry = credential(id)
    if (entry === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'connector not connected' }))
      return
    }
    // A client that leaves before the upstream answers must not leave its call running.
    const abort = new AbortController()
    active.add(abort)
    res.on('close', () => {
      active.delete(abort)
      if (!res.writableFinished) abort.abort()
    })
    const suffix = req.url.slice(`/c/${id}`.length)
    const path = suffix === '' ? '/' : suffix
    const limited = readOnly(id) === true
    const session = sessions.get(id)
    const recover = req.method === 'POST' && session !== undefined && req.headers['mcp-session-id'] === session.id
      ? sessionRecovery?.(id) : undefined
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readAll(req)
    let rpc
    if (req.method === 'POST' && body !== undefined) {
      try { rpc = JSON.parse(body.toString('utf8')) } catch { /* not JSON-RPC */ }
    }
    const send = async (target) => {
      const upstream = await sendUpstream(id, target, req.method, path, req.headers, body, abort.signal)
      if (upstream.statusCode === 404 && recover !== undefined) {
        // Deliver the failed call's response before asking the engine to dispose the client.
        res.once('finish', () => recover(() => sessions.get(id) === session))
      }
      return upstream
    }
    // One refresh + retry when the answer is still unsent. Returning undefined
    // means the client went away while the refresh was in flight.
    const sendWithRefresh = async (target) => {
      let upstream = await send(target)
      if (upstream.statusCode !== 401) return upstream
      let retried = false
      try {
        retried = await onUnauthorized(id) === true
      } catch (error) {
        upstream.destroy()
        throw error
      }
      if (retried) {
        upstream.resume()
        upstream = await send(credential(id) ?? target)
      } else if (abort.signal.aborted) {
        upstream.destroy()
        return undefined
      }
      return upstream
    }
    const failUpstream = (error, upstream) => {
      upstream?.destroy?.()
      if (abort.signal.aborted) return
      log('ds-bot: connector gateway %s: %s', id, error?.message ?? error)
      badGateway(res, error instanceof ConnectorUrlError ? error.message : undefined)
    }
    // Read-only: a write tools/call never reaches the server.
    if (limited && req.method === 'POST' && body !== undefined) {
      if (Array.isArray(rpc)) {
        // A batch could hide a write call, so read-only refuses them outright.
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `The ${id} connector is read-only: batched calls are refused.` } }))
        return
      }
      if (rpc?.method === 'tools/call' && !toolReadOnly(id, rpc.params?.name)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(refuseCall(id, rpc)))
        return
      }
      if (rpc?.method === 'tools/list') {
        let upstream
        let raw
        let isSse
        let payload
        try {
          upstream = await sendWithRefresh(entry)
          if (upstream === undefined) return
          if (upstream.errored) throw upstream.errored
          if (upstream.statusCode === 401 && signInAgain(id, body, upstream, res)) return
          raw = await readAll(upstream, maxToolsListBytes)
          // Reading and decoding are the same failure domain as the stream
          // itself: an answer that cannot decode never reaches the client.
          isSse = String(upstream.headers['content-type'] ?? '').includes('text/event-stream')
          payload = isSse ? sseMessage(raw.toString('utf8')) : raw.toString('utf8')
        } catch (error) {
          failUpstream(error, upstream)
          return
        }
        let out = raw
        try {
          const parsed = payload === null ? null : JSON.parse(payload)
          if (parsed !== null) {
            const filtered = JSON.stringify(processList(id, parsed, true))
            out = isSse ? Buffer.from(`event: message\ndata: ${filtered}\n\n`) : Buffer.from(filtered)
          }
        } catch { /* pass the answer through unchanged */ }
        const heads = {}
        for (const name of RETURN_HEADERS) if (upstream.headers[name] !== undefined) heads[name] = upstream.headers[name]
        if (!isSse) heads['content-length'] = out.length
        else delete heads['content-length']
        res.writeHead(upstream.statusCode ?? 502, heads)
        res.end(out)
        return
      }
    }
    if (!RETRYABLE.has(req.method)) {
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'method not allowed' }))
      return
    }
    let upstream
    try {
      upstream = await sendWithRefresh(entry)
      if (upstream === undefined) return
      if (upstream.errored) throw upstream.errored
    } catch (error) {
      failUpstream(error, upstream)
      return
    }
    if (upstream.statusCode === 401 && req.method === 'POST' && signInAgain(id, body, upstream, res)) return
    if (rpc?.method === 'initialize' && req.headers['mcp-session-id'] === undefined && upstream.statusCode === 200) {
      const idHeader = upstream.headers['mcp-session-id']
      if (typeof idHeader === 'string' && idHeader !== '') sessions.set(id, { id: idHeader })
      else sessions.delete(id)
    }
    // tools/list without the read-only filter still feeds the annotation cache.
    const isList = rpc?.method === 'tools/list'
    const heads = {}
    for (const name of RETURN_HEADERS) if (upstream.headers[name] !== undefined) heads[name] = upstream.headers[name]
    if (!isList || limited) {
      const close = () => { upstream.destroy() }
      res.on('close', close)
      abort.signal.addEventListener('abort', close, { once: true })
      upstream.on('end', () => {
        res.off('close', close)
        abort.signal.removeEventListener('abort', close)
      })
      upstream.on('error', () => {
        res.off('close', close)
        abort.signal.removeEventListener('abort', close)
        if (!abort.signal.aborted) log('ds-bot: connector %s upstream %s stream failed', id, req.method)
        res.destroy()
      })
      res.writeHead(upstream.statusCode ?? 502, heads)
      upstream.pipe(res)
      return
    }
    // Unfiltered tools/list: buffer to learn annotations, then send as-is.
    let raw
    let payload
    try {
      raw = await readAll(upstream, maxToolsListBytes)
      // Decoding belongs to the same failure domain as the read itself, in both
      // the filtered and the unfiltered path.
      const isSse = String(upstream.headers['content-type'] ?? '').includes('text/event-stream')
      payload = isSse ? sseMessage(raw.toString('utf8')) : raw.toString('utf8')
    } catch (error) {
      failUpstream(error, upstream)
      return
    }
    try {
      // Parsing stays best-effort: the answer passes through byte-for-byte even
      // when it is not one parseable JSON-RPC payload.
      if (payload !== null) processList(id, JSON.parse(payload), false)
    } catch { /* annotations stay as they were */ }
    res.writeHead(upstream.statusCode ?? 502, heads)
    res.end(raw)
  }

  return {
    get port() { return port },
    get nonce() { return nonce },
    urlFor(id) { return `http://127.0.0.1:${port}/c/${id}` },
    headers() { return { Authorization: `Bearer ${nonce}` } },
    forget(id) { annotations.delete(id); sessions.delete(id) },
    async listen() {
      if (server !== null) return
      server = createServer((req, res) => {
        req.on('error', () => res.destroy())
        res.on('error', () => req.destroy())
        const found = /^\/c\/([A-Za-z0-9_-]{1,32})/.exec(req.url ?? '')
        if (found === null || !nonceMatches(req.headers.authorization, nonce)) {
          res.writeHead(404)
          res.end()
          return
        }
        handle(found[1], req, res).catch((error) => {
          if (error?.name !== 'AbortError') log('ds-bot: connector gateway: %s', error?.message ?? error)
          badGateway(res)
        })
      })
      server.on('error', error => log('ds-bot: connector gateway server failed: %s', error?.code ?? 'error'))
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      port = server.address().port
    },
    async close() {
      for (const controller of active) controller.abort()
      active.clear()
      const closing = server
      server = null
      if (closing !== null) {
        closing.closeAllConnections?.()
        await new Promise(resolve => closing.close(resolve))
      }
      annotations.clear()
      sessions.clear()
    },
  }
}
