// The connector gateway: one local HTTP server inside the plugin process. Every
// remote connector's mcp-client mounts `http://127.0.0.1:<port>/c/<id>` with a
// random per-process nonce, so no real credential ever reaches the mcp-client
// config. The gateway adds the credential here and streams the answer back.
// When a connector's read-only switch is on, tools/list answers are filtered to
// readOnlyHint tools and write tools/call is refused locally.
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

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

// Upstreams are https; loopback HTTP is allowed for local custom servers.
const loopbackHttp = url => /^http:\/\/(127\.|localhost|::1)/i.test(String(url))

const readAll = stream => new Promise((resolve, reject) => {
  if (stream.errored) { reject(stream.errored); return }
  const chunks = []
  stream.on('data', chunk => chunks.push(chunk))
  stream.on('end', () => resolve(Buffer.concat(chunks)))
  stream.on('error', reject)
})

const parseJsonRpcPayload = (body, contentType) => {
  const raw = body?.toString('utf8') ?? ''
  if (raw.trim() === '') return undefined
  const isSse = String(contentType ?? '').includes('text/event-stream')
  if (isSse) {
    for (const block of raw.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
      if (data === '') continue
      try {
        const parsed = JSON.parse(data)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && ('result' in parsed || 'error' in parsed)) return parsed
      } catch { /* ignore non-JSON SSE keepalive/comment frames */ }
    }
    return undefined
  }
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const awaitWithinSignal = (promise, signal) => {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

const badGateway = (res) => {
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(502, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'connector upstream failed' }))
}

export function createGateway({ credential, readOnly, onUnauthorized, sessionRecovery, reinitTimeoutMs = 30_000, log = () => {} }) {
  const nonce = randomBytes(24).toString('base64url')
  let server = null
  let port = 0
  // Tool annotations seen in tools/list answers, per connector, for read-only checks.
  const annotations = new Map()
  const sessions = new Map()
  const active = new Set()

  const snapshotForwardHeaders = (headers) => {
    const out = {}
    for (const name of FORWARD_HEADERS) {
      if (name === 'mcp-session-id') continue
      if (headers[name] !== undefined) out[name] = headers[name]
    }
    return out
  }

  // Re-establishes an expired upstream MCP session transparently using the client's
  // recorded initialize handshake, mapping the client's stable mcp-session-id onto
  // the fresh upstream session id so dsh-mcp-client never needs to dispose and drop
  // every Bot's registered tools / prompt cache. Only commits the new upstream id
  // atomically AFTER initialize result validation AND notifications/initialized succeed.
  const reinitializeSession = (id, session, initialEntry) => {
    if (session.reinitPromise !== undefined) return session.reinitPromise
    const task = (async () => {
      if (session.closing === true || session.init === undefined || sessions.get(id) !== session) return false
      const controller = new AbortController()
      session.reinitAbort = controller
      active.add(controller)
      try {
        const initTimeout = Number.isFinite(reinitTimeoutMs) && reinitTimeoutMs > 0 ? reinitTimeoutMs : 30_000
        // Single end-to-end deadline covering initialize, OAuth refresh, body reads, and notifications/initialized.
        const initSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(initTimeout)])
        const sendInit = async (target) => {
          let upstream = await sendUpstream(id, target, 'POST', session.init.path, session.init.headers, session.init.body, initSignal)
          if (upstream.statusCode === 401) {
            let retried = false
            try { retried = await awaitWithinSignal(onUnauthorized(id), initSignal) === true } catch { upstream.destroy(); return undefined }
            if (retried) {
              upstream.resume()
              upstream = await sendUpstream(id, credential(id) ?? target, 'POST', session.init.path, session.init.headers, session.init.body, initSignal)
            }
          }
          return upstream
        }
        const target = credential(id) ?? initialEntry
        if (target === undefined) return false
        const initRes = await sendInit(target)
        if (initRes === undefined) return false
        let initBody
        try { initBody = await awaitWithinSignal(readAll(initRes), initSignal) } catch { initRes.destroy(); return false }
        if (session.closing === true || sessions.get(id) !== session) return false
        if (initRes.statusCode !== 200) return false
        const initRpc = parseJsonRpcPayload(initBody, initRes.headers['content-type'])
        if (
          initRpc === undefined
          || initRpc.jsonrpc !== '2.0'
          || session.init.rpcId === undefined
          || initRpc.id !== session.init.rpcId
          || initRpc.error !== undefined
          || initRpc.result === null
          || typeof initRpc.result !== 'object'
          || Array.isArray(initRpc.result)
        ) {
          return false
        }
        const expectedVersion = session.protocolVersion ?? session.init.protocolVersion
        const negotiatedVersion = initRpc.result.protocolVersion
        if (typeof negotiatedVersion !== 'string' || negotiatedVersion === '') return false
        if (typeof expectedVersion === 'string' && expectedVersion !== '' && negotiatedVersion !== expectedVersion) {
          return false
        }
        const rawUpstreamId = initRes.headers['mcp-session-id']
        const nextUpstreamId = typeof rawUpstreamId === 'string' && rawUpstreamId !== '' ? rawUpstreamId : undefined
        if (session.initialized !== undefined) {
          const notifHeaders = nextUpstreamId !== undefined
            ? { ...session.initialized.headers, 'mcp-session-id': nextUpstreamId }
            : session.initialized.headers
          const notifRes = await sendUpstream(
            id,
            credential(id) ?? target,
            'POST',
            session.initialized.path,
            notifHeaders,
            session.initialized.body,
            initSignal,
          ).catch(() => undefined)
          if (notifRes === undefined) return false
          try { await awaitWithinSignal(readAll(notifRes), initSignal) } catch { notifRes.destroy(); return false }
          if (notifRes.statusCode < 200 || notifRes.statusCode >= 300) return false
        }
        if (session.closing === true || sessions.get(id) !== session) return false
        // Atomic commit: publish the initialized upstream session only after full handshake success.
        session.upstreamId = nextUpstreamId
        session.needsReinit = false
        return true
      } catch {
        return false
      } finally {
        active.delete(controller)
        if (session.reinitAbort === controller) session.reinitAbort = undefined
        if (session.reinitPromise === task) session.reinitPromise = undefined
      }
    })()
    session.reinitPromise = task
    return task
  }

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
    const { request } = await loadUndici()
    const target = new URL(entry.url)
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
    if (!/^https:\/\//i.test(entry.url) && !loopbackHttp(entry.url)) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'connector address must be https' }))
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
    const matchesSession = session !== undefined && req.headers['mcp-session-id'] === session.id
    const recover = req.method === 'POST' && matchesSession ? sessionRecovery?.(id) : undefined
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readAll(req)
    let rpc
    if (req.method === 'POST' && body !== undefined) {
      try { rpc = JSON.parse(body.toString('utf8')) } catch { /* not JSON-RPC */ }
    }
    if (matchesSession && typeof req.headers['mcp-protocol-version'] === 'string' && req.headers['mcp-protocol-version'] !== '') {
      session.protocolVersion = req.headers['mcp-protocol-version']
    }
    if (matchesSession && req.method === 'POST' && rpc?.method === 'notifications/initialized' && body !== undefined) {
      session.initialized = { path, headers: snapshotForwardHeaders(req.headers), body }
    }
    const buildOutgoingHeaders = () => {
      if (!matchesSession) return req.headers
      if (session.upstreamId === session.id) return req.headers
      const mapped = { ...req.headers }
      if (session.upstreamId !== undefined) mapped['mcp-session-id'] = session.upstreamId
      else delete mapped['mcp-session-id']
      return mapped
    }
    const mapResponseHeaders = (upstreamHeaders) => {
      const heads = {}
      for (const name of RETURN_HEADERS) if (upstreamHeaders[name] !== undefined) heads[name] = upstreamHeaders[name]
      if (matchesSession && session.upstreamId !== undefined && heads['mcp-session-id'] === session.upstreamId) {
        heads['mcp-session-id'] = session.id
      }
      return heads
    }
    const send = async (target) => {
      // DELETE immediately marks the session closing, aborts any in-flight re-handshake,
      // and detaches local state so concurrent POSTs cannot start a new re-handshake
      // while the upstream DELETE is still in flight.
      if (req.method === 'DELETE' && matchesSession) {
        session.closing = true
        session.reinitAbort?.abort()
        if (sessions.get(id) === session) sessions.delete(id)
      } else if (matchesSession && !session.closing && (session.needsReinit === true || session.reinitPromise !== undefined) && session.init !== undefined) {
        // If a previous request observed an expired upstream session (404), transparently
        // re-run the saved initialize handshake before forwarding this new request so the
        // mounted MCP client keeps its tools registered without busting prompt caches.
        const ok = await reinitializeSession(id, session, target)
        if (!ok) {
          // Handshake failed or timed out: fail this request immediately and trigger
          // sessionRecovery instead of falling back to the dead session or re-entering
          // an unbounded OAuth refresh wait inside sendWithRefresh.
          if (recover !== undefined) {
            if (abort.signal.aborted || res.writableEnded) recover(() => sessions.get(id) === session)
            else res.once('finish', () => recover(() => sessions.get(id) === session))
          }
          if (!abort.signal.aborted && !res.headersSent) {
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'connector session expired' }))
          }
          return undefined
        }
      }
      const effectiveTarget = credential(id) ?? target
      const sentUpstreamId = matchesSession ? session.upstreamId : undefined
      const upstream = await sendUpstream(id, effectiveTarget, req.method, path, buildOutgoingHeaders(), body, abort.signal)
      if (req.method !== 'DELETE' && upstream.statusCode === 404 && matchesSession && !session.closing && session.upstreamId === sentUpstreamId) {
        if (session.init !== undefined) {
          // Never replay the failed call itself; mark the session for transparent
          // re-initialization on the next request instead of disposing the client fiber.
          session.needsReinit = true
        } else if (recover !== undefined) {
          // Deliver the failed call's response before asking the engine to dispose the client.
          res.once('finish', () => recover(() => sessions.get(id) === session))
        }
      }
      return upstream
    }
    // One refresh + retry when the answer is still unsent. Returning undefined
    // means the client went away or failed re-init already ended the response.
    const sendWithRefresh = async (target) => {
      let upstream = await send(target)
      if (upstream === undefined || upstream.statusCode !== 401) return upstream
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
        if (upstream === undefined) return undefined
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
      badGateway(res)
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
        try {
          upstream = await sendWithRefresh(entry)
          if (upstream === undefined) return
          if (upstream.errored) throw upstream.errored
          if (upstream.statusCode === 401 && signInAgain(id, body, upstream, res)) return
          raw = await readAll(upstream)
        } catch (error) {
          failUpstream(error, upstream)
          return
        }
        const isSse = String(upstream.headers['content-type'] ?? '').includes('text/event-stream')
        const payload = isSse ? sseMessage(raw.toString('utf8')) : raw.toString('utf8')
        let out = raw
        try {
          const parsed = payload === null ? null : JSON.parse(payload)
          if (parsed !== null) {
            const filtered = JSON.stringify(processList(id, parsed, true))
            out = isSse ? Buffer.from(`event: message\ndata: ${filtered}\n\n`) : Buffer.from(filtered)
          }
        } catch { /* pass the answer through unchanged */ }
        const heads = mapResponseHeaders(upstream.headers)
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
      const prev = sessions.get(id)
      prev?.reinitAbort?.abort()
      if (typeof idHeader === 'string' && idHeader !== '') {
        const initRpcId = typeof rpc?.id === 'string' || typeof rpc?.id === 'number' ? rpc.id : undefined
        const initProtocolVersion = typeof rpc?.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : undefined
        const headerProtocolVersion = typeof upstream.headers['mcp-protocol-version'] === 'string' && upstream.headers['mcp-protocol-version'] !== ''
          ? upstream.headers['mcp-protocol-version']
          : undefined
        sessions.set(id, {
          id: idHeader,
          upstreamId: idHeader,
          protocolVersion: headerProtocolVersion,
          closing: false,
          init: body !== undefined && initRpcId !== undefined
            ? { path, headers: snapshotForwardHeaders(req.headers), body, protocolVersion: initProtocolVersion, rpcId: initRpcId }
            : undefined,
          initialized: undefined,
          needsReinit: false,
          reinitPromise: undefined,
          reinitAbort: undefined,
        })
      } else {
        sessions.delete(id)
      }
    }
    // tools/list without the read-only filter still feeds the annotation cache.
    const isList = rpc?.method === 'tools/list'
    const heads = mapResponseHeaders(upstream.headers)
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
    try {
      raw = await readAll(upstream)
    } catch (error) {
      failUpstream(error, upstream)
      return
    }
    try {
      const isSse = String(upstream.headers['content-type'] ?? '').includes('text/event-stream')
      const payload = isSse ? sseMessage(raw.toString('utf8')) : raw.toString('utf8')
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
    forget(id) {
      annotations.delete(id)
      const session = sessions.get(id)
      session?.reinitAbort?.abort()
      sessions.delete(id)
    },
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
