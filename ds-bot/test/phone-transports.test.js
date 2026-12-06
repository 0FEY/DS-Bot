import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  parsePairingUri,
  randomToken,
} from '../link.js'
import {
  SshTunnelBridge,
  TailscaleServeBridge,
  buildSshCommands,
  isTailscaleIp,
  normalizeWsServerUrl,
  probeSsh,
  probeTailscale,
  testRelayServer,
  validateIdentityFile,
  validateSshTarget,
} from '../src/host/phone-transports.js'
import { install as installPhone, remoteState } from '../src/host/phone.js'
import { fakeContext } from './fake-ctx.js'

function makeFakeChild() {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.killed = false
  child.kill = (sig) => {
    child.killed = true
    child.exitCode = 0
    queueMicrotask(() => child.emit('exit', 0, sig ?? 'SIGTERM'))
    return true
  }
  return child
}

async function until(read, check) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out')
}

function connectPhone(offer, hello, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(offer.server, {
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: token,
    targetDeviceId: offer.hostDeviceId,
  })
  const secure = new SecureTransport(relay, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, {
    hello,
    handshakeTimeoutMs: 3_000,
  })
  return new RpcClient(secure, 5_000)
}

test('isTailscaleIp, normalizeWsServerUrl, and SSH validators enforce strict bounds', () => {
  assert.equal(isTailscaleIp('100.64.0.1'), true)
  assert.equal(isTailscaleIp('100.100.100.100'), true)
  assert.equal(isTailscaleIp('100.127.255.254'), true)
  assert.equal(isTailscaleIp('100.63.255.255'), false)
  assert.equal(isTailscaleIp('100.128.0.1'), false)
  assert.equal(isTailscaleIp('192.168.1.10'), false)
  assert.equal(isTailscaleIp('not-an-ip'), false)

  assert.equal(normalizeWsServerUrl('wss://relay.example.com'), 'wss://relay.example.com/v1/link')
  assert.equal(normalizeWsServerUrl('wss://relay.example.com/custom'), 'wss://relay.example.com/custom')
  assert.throws(() => normalizeWsServerUrl('https://relay.example.com'), /ws:\/\/ or wss:\/\//)
  assert.throws(() => normalizeWsServerUrl('wss://user:pass@relay.example.com'), /ws:\/\/ or wss:\/\/|credentials/)

  assert.equal(validateSshTarget('alice@vps.example.com'), 'alice@vps.example.com')
  assert.equal(validateSshTarget('my-vps'), 'my-vps')
  assert.throws(() => validateSshTarget('-oProxyCommand=evil'), /leading dash/)
  assert.throws(() => validateSshTarget('alice@-vps.example.com'), /leading dash/)
  assert.throws(() => validateSshTarget('alice@host/path'), /without spaces/)
  assert.throws(() => validateSshTarget('alice@host evil'), /without spaces/)
  assert.throws(() => validateIdentityFile('-f'), /invalid/)
  assert.equal(validateIdentityFile('~/.ssh/id_ed25519'), '~/.ssh/id_ed25519')

  const cmds = buildSshCommands({
    localPort: 8789,
    remoteBind: '127.0.0.1',
    remotePort: 9001,
    target: 'alice@vps.example.com',
    sshPort: 2222,
    identityFile: '~/.ssh/my key',
    hostLabel: 'macbook.local',
  })
  assert.equal(
    cmds.reverseForward,
    "ssh -N -R 127.0.0.1:9001:127.0.0.1:8789 -p 2222 -i ~/'.ssh/my key' -- alice@vps.example.com",
  )
  assert.equal(cmds.localForward, 'ssh -N -L 8789:127.0.0.1:8789 -- macbook.local')
})

test('probeTailscale parses CLI JSON and falls back to CGNAT interfaces when CLI is missing', async () => {
  const fromCli = await probeTailscale({
    execFileFn: async (bin, args) => {
      assert.deepEqual(args, ['status', '--json'])
      return {
        stdout: JSON.stringify({
          BackendState: 'Running',
          CertDomains: ['studio.tail1234.ts.net'],
          Self: {
            HostName: 'studio',
            DNSName: 'studio.tail1234.ts.net.',
            TailscaleIPs: ['100.88.1.42', 'fd7a:115c:a1e0::1'],
          },
        }),
      }
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(fromCli.installed, true)
  assert.equal(fromCli.running, true)
  assert.equal(fromCli.ip, '100.88.1.42')
  assert.equal(fromCli.dnsName, 'studio.tail1234.ts.net')
  assert.equal(fromCli.httpsEnabled, true)

  // Without CLI, non-Tailscale CGNAT interfaces (e.g. ISP en0, generic utun, or non-exact substring names) must NOT be misidentified.
  const ignoredCgnat = await probeTailscale({
    execFileFn: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    networkInterfacesFn: () => ({
      en0: [{ address: '100.64.10.5', family: 'IPv4', internal: false }],
      utun4: [{ address: '100.99.2.3', family: 'IPv4', internal: false }],
      'not-tailscale-vpn': [{ address: '100.88.7.6', family: 'IPv4', internal: false }],
    }),
  })
  assert.equal(ignoredCgnat.installed, false)
  assert.equal(ignoredCgnat.running, false)

  // Explicitly named tailscale0 interface still works when CLI is absent.
  const fromIface = await probeTailscale({
    execFileFn: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    networkInterfacesFn: () => ({
      en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
      tailscale0: [{ address: '100.99.2.3', family: 'IPv4', internal: false }],
    }),
  })
  assert.equal(fromIface.installed, true)
  assert.equal(fromIface.cliPath, null)
  assert.equal(fromIface.running, true)
  assert.equal(fromIface.ip, '100.99.2.3')
  assert.equal(fromIface.httpsEnabled, false)

  const missing = await probeTailscale({
    execFileFn: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(missing.installed, false)
  assert.equal(missing.running, false)

  const sshOk = await probeSsh({
    execFileFn: async () => ({ stdout: '', stderr: 'OpenSSH_9.9p2, LibreSSL 3.3.6\n' }),
  })
  assert.equal(sshOk.available, true)
  assert.match(sshOk.version, /OpenSSH/)
})

test('TailscaleServeBridge uses private serve (never funnel) and cleans up on stop', async () => {
  const calls = []
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: async (bin, args) => {
      calls.push([bin, args])
      return { stdout: '', stderr: '' }
    },
  })
  await bridge.start()
  await bridge.stop()
  await bridge.stop() // idempotent
  assert.deepEqual(calls, [
    ['/usr/local/bin/tailscale', ['serve', '--bg', '--https=8443', 'http://127.0.0.1:8789']],
    ['/usr/local/bin/tailscale', ['serve', '--https=8443', 'off']],
  ])
})

test('SshTunnelBridge passes -- before target, transitions online, and surfaces stderr on exit', async (t) => {
  const spawned = []
  const statuses = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    sshPort: 2222,
    identityFile: '~/.ssh/id_ed25519',
    remoteBind: '127.0.0.1',
    remotePort: 9000,
    localPort: 8789,
    readyGraceMs: 25,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeChild()
      spawned.push({ cmd, args, opts, child })
      return child
    },
    onStatus: s => statuses.push(s),
  })
  t.after(() => bridge.stop())

  bridge.start()
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].cmd, 'ssh')
  assert.equal(spawned[0].opts.shell, false)
  const args = spawned[0].args
  assert.equal(args[args.length - 2], '--')
  assert.equal(args[args.length - 1], 'alice@vps.example.com')
  assert.ok(args.includes('-R'))
  assert.ok(args.includes('127.0.0.1:9000:127.0.0.1:8789'))
  assert.ok(args.includes('LogLevel=VERBOSE'))

  // Real verbose stderr confirmation transitions online immediately.
  spawned[0].child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:9000, connect 127.0.0.1:8789\n')
  await until(() => bridge.status, s => s === 'online')
  assert.equal(bridge.error, undefined)

  // Simulate remote disconnect with debug lines + real error line.
  spawned[0].child.stderr.emit('data', 'Warning: remote port forwarding failed for listen port 9000\ndebug1: Exit status -1\n')
  spawned[0].child.exitCode = 255
  spawned[0].child.emit('exit', 255, null)
  assert.equal(bridge.status, 'offline')
  assert.match(bridge.error, /remote port forwarding failed/)

  await bridge.stop()
  assert.equal(bridge.status, 'stopped')
})

test('testRelayServer checks /v1/auth-info and falls back to /healthz', async () => {
  const authOk = await testRelayServer('wss://my-relay.example.com', {
    fetchFn: async (url) => {
      assert.equal(url, 'https://my-relay.example.com/v1/auth-info')
      return new Response(JSON.stringify({ authMode: 'off' }), { status: 200 })
    },
  })
  assert.equal(authOk.ok, true)
  assert.equal(authOk.authMode, 'off')
  assert.equal(authOk.url, 'wss://my-relay.example.com/v1/link')
  assert.ok(authOk.latencyMs >= 1)

  const fallback = await testRelayServer('wss://legacy.example.com/v1/link', {
    fetchFn: async (url) => {
      if (url.endsWith('/v1/auth-info')) return new Response('not found', { status: 404 })
      assert.equal(url, 'https://legacy.example.com/healthz')
      return new Response('ok\n', { status: 200 })
    },
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.authMode, 'off')

  const bad = await testRelayServer('http://not-ws.example.com')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /ws:\/\/ or wss:\/\//)

  // Non-relay server returning 200 HTML must NOT pass as reachable relay.
  const htmlServer = await testRelayServer('wss://not-a-relay.example.com', {
    fetchFn: async () => new Response('<html>hello</html>', { status: 200 }),
  })
  assert.equal(htmlServer.ok, false)
  assert.match(htmlServer.error, /valid DS Bot relay/)
})

test('host phone module supports SSH manual direct pairing, Tailscale Serve lifecycle, and legacy migration', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-transports-'))
  // Seed a legacy phone.json with a custom relay URL and no `mode` field.
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    on: false,
    server: 'wss://legacy-relay.example/v1/link',
    devices: [],
  }))
  const ctx = fakeContext()
  const serveCalls = []
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(rt, {
    probeTailscaleFn: async () => ({
      installed: true,
      cliPath: '/usr/local/bin/tailscale',
      running: true,
      backendState: 'Running',
      ip: '100.77.8.9',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      httpsEnabled: true,
    }),
    probeSshFn: async () => ({ available: true, version: 'OpenSSH_9.9' }),
    execFileFn: async (bin, args) => {
      serveCalls.push([bin, args])
      return { stdout: '', stderr: '' }
    },
  })
  rt.phoneServe(async (endpoint) => ({ ok: true, value: { endpoint, ok: true } }))
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Legacy phone.json migrates seamlessly to custom-relay mode.
  const initial = rt.phoneView()
  assert.equal(initial.mode, 'custom-relay')
  assert.equal(initial.server, 'wss://legacy-relay.example/v1/link')
  assert.equal(initial.customServer, 'wss://legacy-relay.example/v1/link')

  // Switch to SSH manual mode with ephemeral local port 0, pair directly over 127.0.0.1!
  await rt.phoneEndpoint('phone-set', { mode: 'ssh', ssh: { managed: false, localPort: 0 }, on: true })
  const sshView = await until(async () => rt.phoneView(), v => v.status === 'online')
  assert.equal(sshView.mode, 'ssh')
  assert.equal(sshView.webSupported, false)
  assert.equal(sshView.listening.host, '127.0.0.1')
  assert.ok(sshView.listening.port > 0)
  assert.equal(sshView.server, `ws://127.0.0.1:${sshView.listening.port}/v1/link`)

  const paired = await rt.phoneEndpoint('phone-pair', {})
  assert.equal(paired.pairing.browserUri, undefined, 'direct mode omits browserUri when no /web/ server is attached')
  const offer = parsePairingUri(paired.pairing.uri)
  assert.equal(offer.server, sshView.server)

  const client = connectPhone(offer, { name: 'SSH Phone', pairingCode: offer.code })
  t.after(() => client.close())
  await client.connect()
  const reply = await client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.deepEqual(reply, { ok: true, value: { endpoint: 'hello', ok: true } })
  await client.close()

  // Remote state strips local-only ssh/tailscale/probe/listening/pairing fields.
  const sanitized = remoteState({ phone: paired })
  assert.equal(sanitized.phone.pairing, undefined)
  assert.equal(sanitized.phone.ssh, undefined)
  assert.equal(sanitized.phone.tailscale, undefined)
  assert.equal(sanitized.phone.probe, undefined)
  assert.equal(sanitized.phone.listening, undefined)

  // Switch to Tailscale Serve mode: runs `tailscale serve --bg --https=8443 http://127.0.0.1:<port>`.
  await rt.phoneEndpoint('phone-set', {
    mode: 'tailscale',
    tailscale: { useServe: true, servePort: 8443, localPort: 0 },
    on: true,
  })
  const tsView = await until(async () => rt.phoneView(), v => v.status === 'online')
  assert.equal(tsView.mode, 'tailscale')
  assert.equal(tsView.server, 'wss://desk.tail99.ts.net:8443/v1/link')
  assert.equal(tsView.listening.host, '127.0.0.1')
  assert.equal(serveCalls.length, 1)
  assert.deepEqual(serveCalls[0][1].slice(0, 3), ['serve', '--bg', '--https=8443'])

  // Turning off cleans up `tailscale serve --https=8443 off`.
  await rt.phoneEndpoint('phone-set', { on: false })
  await until(async () => serveCalls.length, n => n >= 2)
  assert.deepEqual(serveCalls[1][1], ['serve', '--https=8443', 'off'])

  // Turning back on with invalid SSH target rejects cleanly via phone-set validation.
  await assert.rejects(
    () => rt.phoneEndpoint('phone-set', { mode: 'ssh', ssh: { managed: true, target: '-oProxyCommand=bad' } }),
    /leading dash/,
  )

  // Managed loopback SSH reverse tunnel without publicUrl must NOT emit an unreachable 127.0.0.1 pairing URL.
  const managedHome = mkdtempSync(join(tmpdir(), 'dsb-phone-ssh-loopback-'))
  const managedCtx = fakeContext()
  const managedRt = {
    home: managedHome,
    ctx: managedCtx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(managedRt, {
    spawnFn: () => {
      const child = makeFakeChild()
      queueMicrotask(() => child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:8787\n'))
      return child
    },
    sshReadyGraceMs: 50,
  })
  managedRt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => {
    await managedCtx.dispose()
    rmSync(managedHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await managedRt.phoneEndpoint('phone-set', {
    mode: 'ssh',
    ssh: { managed: true, target: 'alice@vps.example', remoteBind: '127.0.0.1', remotePort: 8787, localPort: 0, publicUrl: '' },
    on: true,
  })
  const managedView = await until(async () => managedRt.phoneView(), v => v.status === 'online')
  assert.equal(managedView.server, '', 'loopback managed reverse tunnel without publicUrl leaves server empty')
  await assert.rejects(
    () => managedRt.phoneEndpoint('phone-pair', {}),
    /Public address/,
  )
})
