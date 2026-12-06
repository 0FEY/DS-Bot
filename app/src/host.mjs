// The Host: the shell runs this file in plain Node on Linux and Electron's Node mode elsewhere.
// It boots the app's own `ds-bot` profile
// on a loopback port and reports the launch URL over IPC. With DS_BOT_CHECK, the path of a JSON list
// of Session ids, it boots the first-run check's profile instead and reports which of them it cannot read.
// Follows DeepSeek Harness apps/desktop-host/src/index.ts (MIT); see NOTICE.
import './install-socket-tos-guard.mjs'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve, win32 } from 'node:path'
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
// finish() reports through the same sendMessage seam serve() uses, so a test's broken channel
// reaches the ready/checked report exactly the way it reaches fatal and shutdown-complete.
async function bootHost(sendMessage = send) {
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
      await sendMessage({ type: 'checked', unreadable: await unreadableSessions(persistence, JSON.parse(readFileSync(check, 'utf8'))) })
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
    await sendMessage({ type: 'ready', url, injections: webServer.collectIndexInjections(connection.browserPeer) })
  }
  return { application, finish }
}

// process.send on a concurrently closed channel reports these, in the write callback or as
// an 'error' event on the process: the write broke because the channel did, and the channel
// closing is the disconnect the lifecycle already handles.
const IPC_CLOSE_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_DISCONNECTED'])

/**
 * Own the Host's lifetime: the shell's shutdown request and a boot failure both end the
 * engine here. `io` is the process and its IPC channel, replaceable by tests.
 *
 * The exit code is the Host's only report of how it ended — the shell reads a nonzero exit
 * as failure even when the fatal message raced its own stop. DSH's createProcessShutdown
 * coalesces every shutdown call to the FIRST code it sees, so a `shutdown(0)` already in
 * flight when the fatal error arrives cannot be re-coded — the controller would complete(0),
 * or worse forceExit(0) with process.exit(0) when disposal throws or outlives its timeout,
 * which no assignment to process.exitCode can undo. The design therefore keeps shutdown(0)
 * from ever being FIRST when a boot or finish failure is in play, and arms the failure
 * synchronously so nothing can slip underneath it:
 *
 * - a graceful stop (the shell's `shutdown` message or a disconnect) asks for exit 0
 * - fatal() marks `failed` and `process.exitCode = 1` synchronously, before its first await,
 *   so a concurrent stop always observes the failure and no window exists where stop(0)
 *   locks the exit code while fatal() is still waiting on its report
 * - stop() awaits the boot-and-finish run before it touches the engine's controller. Every
 *   run-sourced fatal error is armed in the run's rejection handler, which runs one
 *   microtask before the awaiting stop continues, so the controller's first call is
 *   shutdown(1) for any boot or finish failure — even one surfacing while the shell's
 *   shutdown request waits
 * - a fatal error arriving from outside the run while a graceful disposal is already in
 *   flight cannot re-code the coalesced controller; it still arms the exit code synchronously
 *   and assigns it once more after the shutdown promise settles, so complete(0) is never
 *   the last word the event loop reads
 * - `shutdown-complete` belongs to a graceful stop alone; it is suppressed the moment the
 *   Host has failed, whether the failure landed before or during the stop
 * - a Host without IPC (or with it already closed) still disposes its engine on a fatal
 *   error instead of hanging until someone kills it
 *
 * @param {(sendMessage: (message: object) => Promise<void>) => Promise<{ application: Promise<{ shutdown: { shutdown: (code: number) => Promise<void> } }>, finish: () => Promise<void> }>} boot
 *   the engine boot, given the lifecycle's own sendMessage so finish() reports through the
 *   same seam; `finish` reports `ready` or `checked` and rejects on a post-boot fatal error
 * @param {{ proc?: NodeJS.Process, sendMessage?: (message: object) => Promise<void> }} io
 *   the process and its IPC channel
 * @returns {{ stop: (code?: number, options?: { notify?: boolean }) => Promise<void>, fatal: (error: unknown) => Promise<void> }}
 *   the lifecycle handles: stop never rejects, fatal never throws
 */
export function serve(boot, { proc = process, sendMessage = send } = {}) {
  // The boot starts once here; the run and a stop share its one promise. The boot reports
  // through the lifecycle's own channel so a test's sendMessage seam reaches finish() too.
  const booted = Promise.resolve().then(() => boot(sendMessage))
  // `failed` is the one-way latch every stop observes, armed synchronously in fatal();
  // `fatalPromise` coalesces re-entrant calls to the one fatal shutdown in flight.
  let failed = false
  let fatalPromise
  let stopping
  const stop = (code = 0, { notify = true } = {}) => stopping ??= (async () => {
    try {
      // A boot that failed has nothing to shut down; the shell already has the failure.
      const { application } = await booted
      const running = await application.catch(() => undefined)
      // The run must settle before the controller is invoked: its rejection handler arms
      // `failed` one microtask before this continuation can observe the settled run, so the
      // FIRST shutdown call DSH's coalescing controller ever sees is already coded 1 for a
      // boot or finish failure. The settled run never rejects here — its handler swallows
      // the rejection — and a healthy finished run costs one microtask.
      await run.catch(() => undefined)
      await running?.shutdown.shutdown(failed ? 1 : code)
    } catch {}
    // `failed` is read at this point, not before the awaits: a fatal error landing mid-stop
    // — even while disposal was still running — must silence the orderly-end report.
    if (notify && !failed) {
      try {
        await sendMessage({ type: 'shutdown-complete' })
      } catch {}
    }
    if (proc.connected) proc.disconnect()
  })()
  proc.on('message', (message) => { if (message?.type === 'shutdown') void stop() })
  proc.once('disconnect', () => { void stop() })
  // process.send on a channel the shell has just closed can emit 'error' on the process in
  // addition to failing its write callback; without a listener that error is an uncaught
  // exception. The channel closing is the disconnect the lifecycle already handles, so the
  // expected IPC errors are noise here. Anything else is a genuine process fault and takes
  // the fatal path instead of crashing past the shell's error report. The listener stays
  // for the process's life — these errors are likeliest during teardown — and the lifecycle
  // owns the only proc it is ever attached to.
  proc.on('error', (error) => {
    if (IPC_CLOSE_CODES.has(error?.code)) return
    console.error(error)
    void fatal(error).catch(() => undefined)
  })

  const fatal = (error) => fatalPromise ??= (async () => {
    // Everything up to the first await runs synchronously in the caller's frame: the latch
    // and the exit code are armed before any concurrent stop or re-entrant fatal call can
    // interleave, and the coalescing promise above already exists for the next caller.
    failed = true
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
    // An out-of-band fatal error can still land while a graceful disposal is in flight;
    // that controller is coalesced to code 0 and its complete() rewrote the exit code after
    // the assignment above. The fatal error is the real end of this Host, so exit 1 has the
    // last word the event loop can read. (Nothing can re-arm a process.exit(0) fired from
    // the controller's timeout path — the ordering in stop() keeps shutdown(0) from ever
    // being first for boot and finish failures, which is where fatal errors come from.)
    proc.exitCode = 1
    if (proc.connected) proc.disconnect()
  })()

  const run = booted.then(({ finish }) => finish())
  run.catch((error) => {
    // finish() reporting ready/checked on a channel that broke mid-write rejects with an
    // IPC error. When a graceful stop is already underway — or the channel is verifiably
    // gone, meaning the disconnect stop is on its way — that rejection is the parent
    // leaving, not a Host failure: turning it into fatal() would rewrite an orderly exit 0
    // to 1. Only an intact channel makes the failure real — the shell is still there but
    // will never see its ready.
    if (!failed && IPC_CLOSE_CODES.has(error?.code) && (stopping !== undefined || proc.connected !== true)) return
    void fatal(error).catch(() => undefined)
  }).catch(() => undefined)
  return { stop, fatal }
}

// Only the entrypoint boots: the tests import this file for serve() and must not start an engine.
// argv[1] and this file can sit under symlinks or differing path spellings, so both sides compare
// by real path. Windows drive-letter casing is user input, not identity — `c:\x` and `C:\x`
// are the same file and the APIs disagree on the spelling — so both sides fold to lowercase.
const foldDriveCase = (file) => file.replace(/^[A-Za-z]:/u, (drive) => drive.toLowerCase())
const resolveLexically = (file, platform) => (platform === 'win32' ? win32.resolve(file) : resolve(file))
const realpathOr = (file, fallback) => {
  try {
    return realpathSync.native(file)
  } catch {
    try {
      // Electron patches realpathSync itself to see inside asar images; where the native
      // version refuses, the patched one may still resolve.
      return realpathSync(file)
    } catch {
      return fallback
    }
  }
}

// realpathSync.native always throws on a path inside an asar image — the inner part exists
// only in the archive — so a blind fallback to resolve() compared symlinked spellings
// lexically while Electron's patched realpath resolves them, and `import.meta.url` never
// matched `argv[1]` spelled through the link. The archive file itself is real though: split
// at the `.asar` boundary, resolve the outer file with the filesystem's own truth, and
// rejoin the inner part unchanged.
export const canonical = (file, platform = process.platform) => {
  const asar = /^(.+?\.asar)(?=[/\\]|$)(.*)$/isu.exec(file)
  const spelling = asar !== null
    ? join(realpathOr(asar[1], asar[1]), asar[2])
    : realpathOr(file, resolveLexically(file, platform))
  return foldDriveCase(spelling)
}

if (process.argv[1] !== undefined && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) {
  serve(bootHost)
}
