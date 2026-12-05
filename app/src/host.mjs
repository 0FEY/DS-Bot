// The Host: the shell runs this file in plain Node on Linux and Electron's Node mode elsewhere.
// It boots the app's own `ds-bot` profile
// on a loopback port and reports the launch URL over IPC. With DS_BOT_CHECK, the path of a JSON list
// of Session ids, it boots the first-run check's profile instead and reports which of them it cannot read.
// Follows DeepSeek Harness apps/desktop-host/src/index.ts (MIT); see NOTICE.
import './install-socket-tos-guard.mjs'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { loadLayeredEnv, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { writeAppPatch } from './app-patch.mjs'
import { CHECK_PROFILE, INSTALL_ANCHOR, loadAppProfile, loadCheckProfile, PROFILE } from './profile.mjs'
import { reconcileGoal } from './goal-patch.mjs'
import { reconcileOfficeRuntime } from './office-patch.mjs'
import { reconcileSearchSelector } from './search-patch.mjs'
import { unreadableSessions } from './session-check.mjs'

const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024

const send = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
})

// Boots the engine and returns the application promise and what the profile does once it is up.
// Kept apart from the lifecycle in serve() so both halves run under the test's own seam.
async function bootHost() {
  const pnpm = process.argv[2]
  const check = process.env.DS_BOT_CHECK || undefined
  const profile = check === undefined ? loadAppProfile() : loadCheckProfile()
  reportSkippedBundles('dsh', profile)
  // The Office payload is the app's own, for the team profile; the first-run check reads
  // chats without it.
  const office = check === undefined ? reconcileOfficeRuntime(profile) : { patchFiles: [] }
  // ds-bot reads the payload's Node for the Office commands it runs itself.
  if (office.node !== undefined) process.env.DS_BOT_OFFICE_NODE = office.node
  // ds-bot's plugin runtime reuses the bundled pnpm for npm-packaged MCP presets
  // when neither npx nor pnpm is installed on the user's PATH.
  if (pnpm !== undefined) {
    process.env.DS_BOT_PACKAGE_MANAGER = JSON.stringify({
      command: process.execPath,
      args: ['--expose-internals', pnpm],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  }
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: check === undefined ? PROFILE : CHECK_PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: check === undefined ? [...writeAppPatch(profile), ...reconcileSearchSelector(profile), ...reconcileGoal(profile), ...office.patchFiles] : [],
    args: ['--no-open', '--port', process.env.DS_BOT_PORT || '0'],
    ...(pnpm === undefined ? {} : {
      packageManager: { command: process.execPath, args: ['--expose-internals', pnpm], env: { ELECTRON_RUN_AS_NODE: '1' } },
    }),
  })
  const finish = async () => {
    const { ctx } = await application
    if (check !== undefined) {
      const persistence = ctx.get('sessionPersistence')
      if (persistence === undefined) throw new Error(`The profile in ${profile.dir} does not store Sessions.`)
      await send({ type: 'checked', unreadable: await unreadableSessions(persistence, JSON.parse(readFileSync(check, 'utf8'))) })
      return
    }
    const [webServer, connection] = [ctx.get('webServer'), ctx.get('connection')]
    // A profile patch can turn these rows off; then the window has nothing to talk to.
    if (webServer === undefined || connection === undefined) throw new Error(`The profile in ${profile.dir} does not start the engine's web server and connection`)
    // ds-bot waits on these before it registers its API. A Session-store failure
    // must reach the shell's error box here, not read as an endless
    // "Setting up your Main Bot…" in a window that looks ready (#516). The Host
    // process attaches the engine log tail — the real cause — to this message.
    const missing = ['sessionController', 'workspaceRegistry'].filter(name => ctx.get(name) === undefined)
    if (missing.length > 0) throw new Error(`The profile in ${profile.dir} did not start ${missing.join(', ')}; the engine log has the cause`)
    const url = connection.authenticatedUrl(`http://127.0.0.1:${String(webServer.port)}`)
    // The window is the owner's page; DSH 0.2.2 builds the injections for the Peer they serve.
    await send({ type: 'ready', url, injections: webServer.collectIndexInjections(connection.browserPeer) })
  }
  return { application, finish }
}

/**
 * Own the Host's lifetime: the shell's shutdown request and a boot failure both end the
 * engine here. `io` is the process and its IPC channel, replaceable by tests.
 *
 * The exit code is the Host's only report of how it ended — the shell reads a nonzero exit
 * as failure even when the fatal message raced its own stop. DSH's createProcessShutdown
 * coalesces every shutdown call to the FIRST code it sees, so one `shutdown(0)` from a
 * disconnect would erase the fatal exit code 1. The rules that keep the code truthful:
 *
 * - a graceful stop (the shell's `shutdown` message or a disconnect) asks for exit 0
 * - a fatal error asks for exit 1 and reports `fatal` FIRST, so the shell learns the cause
 *   even while disposal is still running
 * - `process.exitCode` is assigned once more after the shutdown promise settles: when the
 *   graceful stop won the race its `complete(0)` must not be the last word, and when the
 *   fatal stop won it the assignment is a no-op
 * - `shutdown-complete` belongs to a graceful stop alone; after a fatal report it would
 *   read as an orderly end
 * - a Host without IPC (or with it already closed) still disposes its engine on a fatal
 *   error instead of hanging until someone kills it
 *
 * @param {() => Promise<{ application: Promise<{ shutdown: { shutdown: (code: number) => Promise<void> } }>, finish: () => Promise<void> }>} boot
 *   the engine boot; `finish` reports `ready` or `checked` and rejects on a post-boot fatal error
 * @param {{ proc?: NodeJS.Process, sendMessage?: (message: object) => Promise<void> }} io
 *   the process and its IPC channel
 * @returns {{ stop: (code?: number, options?: { notify?: boolean }) => Promise<void>, fatal: (error: unknown) => Promise<void> }}
 *   the lifecycle handles: stop never rejects, fatal never throws
 */
export function serve(boot, { proc = process, sendMessage = send } = {}) {
  // The boot starts once here; the run and a stop share its one promise.
  const booted = Promise.resolve().then(boot)
  let stopping
  const stop = (code = 0, { notify = true } = {}) => stopping ??= (async () => {
    try {
      // A boot that failed has nothing to shut down; the shell already has the failure.
      const { application } = await booted
      const running = await application.catch(() => undefined)
      await running?.shutdown.shutdown(code)
    } catch {}
    if (notify) {
      try {
        await sendMessage({ type: 'shutdown-complete' })
      } catch {}
    }
    if (proc.connected) proc.disconnect()
  })()
  proc.on('message', (message) => { if (message?.type === 'shutdown') void stop() })
  proc.once('disconnect', () => { void stop() })

  const fatal = async (error) => {
    console.error(error)
    // The exit code stands even if nothing below finishes: a send without an answer keeps
    // no handle open, so the process can still end naturally with the failure visible.
    proc.exitCode = 1
    const message = error instanceof Error ? error.message : String(error)
    const diagnostic = inspect(error, { depth: 4, maxArrayLength: 50 }).slice(0, MAX_FATAL_DIAGNOSTIC_CHARS)
    try {
      await sendMessage({ type: 'fatal', message, diagnostic })
    } catch {}
    await stop(1, { notify: false })
    // A graceful stop already running coalesced the engine's shutdown to code 0 and its
    // complete() rewrote the exit code after the assignment above; the fatal error is the
    // real end of this Host, so exit 1 has the last word.
    proc.exitCode = 1
    if (proc.connected) proc.disconnect()
  }

  const run = booted.then(({ finish }) => finish())
  run.catch((error) => { void fatal(error) }).catch(() => undefined)
  return { stop, fatal }
}

// Only the entrypoint boots: the tests import this file for serve() and must not start an engine.
// argv[1] and this file can sit under symlinks or differing path spellings, so both sides compare
// by real path, with the plain resolution as the fallback for an entry inside an asar image.
const canonical = (file) => {
  try {
    return realpathSync.native(file)
  } catch {
    return resolve(file)
  }
}
if (process.argv[1] !== undefined && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) {
  serve(bootHost)
}
