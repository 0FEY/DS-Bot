import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Gateway, type GatewayOptions } from './gateway.ts'
import { DeviceStore } from './store.ts'
import { LINK_PATH } from '../src/frames.ts'
import { serveWeb } from './web.ts'

export { LINK_PATH }

export interface RelayServerOptions extends Omit<GatewayOptions, 'store' | 'serverVersion'> {
  port?: number
  host?: string
  /** Optional Unix domain socket path; avoids loopback TCP overhead behind a local TLS proxy. */
  socketPath?: string
  /** File mode applied to `socketPath` on POSIX hosts (default 0o660). */
  socketMode?: number
  dataFile?: string
  webDir?: string
}

export interface RelayServer {
  /** The WebSocket address phones and computers connect to. */
  url: string
  close(): Promise<void>
}

const VERSION = 'ds-bot-link/0.1.0'

function removeStaleSocket(socketPath: string): void {
  let stat
  try {
    stat = lstatSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isSocket()) {
    throw new Error(`Refusing to remove non-socket path: ${socketPath}`)
  }
  unlinkSync(socketPath)
}

export async function startRelayServer(options: RelayServerOptions = {}): Promise<RelayServer> {
  const { port: listenPort, host, socketPath, socketMode, dataFile, webDir, ...limits } = options
  const store = new DeviceStore(dataFile)
  const gateway = new Gateway({ ...limits, store, serverVersion: VERSION })
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
      return
    }
    if (webDir && serveWeb(req, res, webDir)) return
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://local').pathname !== LINK_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    gateway.handleUpgrade(req, socket, head)
  })
  let url: string
  if (socketPath) {
    removeStaleSocket(socketPath)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => { server.off('error', reject); resolve() })
    })
    if (process.platform !== 'win32') chmodSync(socketPath, socketMode ?? 0o660)
    url = `ws+unix://${socketPath}:${LINK_PATH}`
  } else {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(listenPort ?? 0, host ?? '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    const { address, port } = server.address() as AddressInfo
    const shown = address.includes(':') ? `[${address}]` : address
    url = `ws://${shown}:${port}${LINK_PATH}`
  }
  return {
    url,
    async close() {
      gateway.close()
      store.flush()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      if (socketPath) {
        try { removeStaleSocket(socketPath) } catch { /* best-effort cleanup */ }
      }
    },
  }
}
