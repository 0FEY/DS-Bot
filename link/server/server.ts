import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { AccountAuthenticator, type AccountAuthConfig } from './auth.ts'
import { Gateway, type GatewayOptions } from './gateway.ts'
import { DeviceStore } from './store.ts'
import { LINK_PATH } from '../src/frames.ts'
import { serveWeb } from './web.ts'

export { LINK_PATH }
export type { AccountAuthConfig, AuthMode } from './auth.ts'

export interface RelayServerOptions extends Omit<GatewayOptions, 'store' | 'serverVersion' | 'accountAuth'> {
  port?: number
  host?: string
  dataFile?: string
  webDir?: string
  accountAuth?: AccountAuthConfig
}

export interface RelayServer {
  /** The WebSocket address phones and computers connect to. */
  url: string
  close(): Promise<void>
}

const VERSION = 'ds-bot-link/0.1.0'

export async function startRelayServer(options: RelayServerOptions = {}): Promise<RelayServer> {
  const { port: listenPort, host, dataFile, webDir, accountAuth: authConfig, ...limits } = options
  const accountAuth = authConfig ? new AccountAuthenticator(authConfig) : undefined
  const store = new DeviceStore(dataFile)
  const gateway = new Gateway({ ...limits, store, serverVersion: VERSION, accountAuth })
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
      return
    }
    if (req.method === 'GET' && pathname === '/v1/auth-info') {
      const info = accountAuth?.info() ?? { authMode: 'off' }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }).end(JSON.stringify(info))
      return
    }
    if (webDir && serveWeb(req, res, webDir, { authOrigin: accountAuth?.authOrigin })) return
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://local').pathname !== LINK_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    gateway.handleUpgrade(req, socket, head)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort ?? 0, host ?? '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const { address, port } = server.address() as AddressInfo
  const shown = address.includes(':') ? `[${address}]` : address
  return {
    url: `ws://${shown}:${port}${LINK_PATH}`,
    async close() {
      gateway.close()
      store.flush()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
