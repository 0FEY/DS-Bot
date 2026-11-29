// main.log: the main process's console output and the Host's, in the app's own userData
// (%APPDATA%\DS Bot\logs on Windows), redacted before it is written and kept to three
// files of 2 MB (docs/plans/2026-10-26-windows-onboarding.md §3).
import { closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, writeSync } from 'node:fs'
import { mkdir, open, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const LOG_LIMIT = 2 * 1024 * 1024
export const LOG_FILES = 3
export const LOG_BUFFER_LIMIT = 2 * 1024 * 1024
const FLUSH_INTERVAL_MS = 30
const FLUSH_HIGH_WATER = 64 * 1024
// A line without its end (a progress line redrawn with \r) is written once it gets this long.
const PARTIAL_MAX = 8 * 1024
const TAIL_BLOCK = 16 * 1024

/** main.log, then main.1.log and main.2.log, newest first. */
export const logNames = (count = LOG_FILES) => Array.from({ length: count }, (_, index) => (index === 0 ? 'main.log' : `main.${String(index)}.log`))

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/**
 * Removes what must not reach a log or a copied report: the launch token, API keys, the query of
 * a sign-in callback and the user's home folder, which names the user.
 * @param {{ home?: string, platform?: string }} [options]
 * @returns {(text: string) => string}
 */
export function redactor({ home = homedir(), platform = process.platform } = {}) {
  const parts = home.split(/[\\/]+/u).filter(Boolean)
  // Any separator, doubled as in JSON, and on Windows any case: the same folder. A home of '/'
  // or '' names nobody.
  const lead = /^[\\/]/u.test(home) ? '[\\\\/]' : ''
  const homePattern = parts.length > 0 ? new RegExp(`${lead}${parts.map(escape).join('[\\\\/]+')}(?=[\\\\/\\s"'\`<>|:;,)\\]}]|$)`, platform === 'win32' ? 'giu' : 'gu') : undefined
  const label = platform === 'win32' ? '%USERPROFILE%' : '~'
  return (text) => {
    let out = text
    if (out.includes('=')) out = out.replace(/(token=)[^&\s"'<>]+/giu, '$1<hidden>')
    if (out.includes('/oauth/callback?')) out = out.replace(/(\/oauth\/callback)\?[^\s"'<>]+/gu, '$1?<hidden>')
    if (out.includes('sk-')) out = out.replace(/\bsk-[A-Za-z0-9][\w-]*/gu, 'sk-<hidden>')
    if (out.includes('Bearer')) out = out.replace(/\b(Bearer\s+)[\w.~+/=-]+/gu, '$1<hidden>')
    if (out.includes('://') && out.includes('@')) out = out.replace(/((?:https?|socks(?:4a?|5h?)?):\/\/)[^/\s"'<>@]+@/giu, '$1<hidden>@')
    if (homePattern !== undefined) out = out.replace(homePattern, label)
    return out
  }
}

/**
 * Splits a chunk of output into whole lines; the rest waits for the next chunk.
 * @returns {{ lines: string[], rest: string }}
 */
export function splitLines(rest, chunk) {
  const pieces = (rest + chunk).split(/\r?\n/u)
  let tail = pieces.pop() ?? ''
  const lines = pieces.map(line => line.replace(/\r/gu, ''))
  if (tail.length > PARTIAL_MAX) {
    lines.push(tail.replace(/\r/gu, ''))
    tail = ''
  }
  return { lines, rest: tail }
}

/** Whether a write of `add` bytes goes into a fresh file. */
export const shouldRotate = (size, add, limit = LOG_LIMIT) => size > 0 && size + add > limit

/** Shifts main.log to main.1.log and so on; the oldest is overwritten. */
export function rotate(dir, count = LOG_FILES) {
  const names = logNames(count)
  for (let index = names.length - 1; index > 0; index -= 1) {
    try {
      renameSync(join(dir, names[index - 1]), join(dir, names[index]))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

async function rotateAsync(dir, count = LOG_FILES, aborted = () => false) {
  const names = logNames(count)
  for (let index = names.length - 1; index > 0; index -= 1) {
    if (aborted()) return
    try {
      await withTransientRetries(() => rename(join(dir, names[index - 1]), join(dir, names[index])), aborted)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

const TRANSIENT_LOG_ERRORS = new Set(['EBUSY', 'EACCES', 'EPERM', 'EMFILE', 'ENFILE'])
const transientLogError = error => TRANSIENT_LOG_ERRORS.has(error?.code)
const retryDelay = failures => Math.min(160, 5 * (2 ** (failures - 1)))
const retryWait = new Int32Array(new SharedArrayBuffer(4))

function withTransientSyncRetries(operation) {
  for (let failures = 0;;) {
    try {
      return operation()
    } catch (error) {
      if (!transientLogError(error) || failures >= 5) throw error
      failures += 1
      Atomics.wait(retryWait, 0, 0, retryDelay(failures))
    }
  }
}

async function withTransientRetries(operation, aborted) {
  for (let failures = 0;;) {
    if (aborted()) throw new Error('log flush aborted')
    try {
      return await operation()
    } catch (error) {
      if (!transientLogError(error) || failures >= 5 || aborted()) throw error
      failures += 1
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, retryDelay(failures))
        timer.unref?.()
      })
    }
  }
}

function writeAllSync(fd, text) {
  if (text === '') return 0
  // writeSync may take only part of a buffer; the rest of the batch must still reach the file.
  const buffer = Buffer.from(text)
  for (let done = 0; done < buffer.length;) {
    const wrote = withTransientSyncRetries(() => writeSync(fd, buffer, done, buffer.length - done))
    if (wrote <= 0) throw new Error('log write made no progress')
    done += wrote
  }
  return buffer.length
}

async function writeAllAsync(fh, inFlight, aborted) {
  const { buffer } = inFlight
  let written = 0
  while (inFlight.done < buffer.length) {
    if (aborted()) return written
    const { bytesWritten } = await withTransientRetries(
      () => fh.write(buffer, inFlight.done, buffer.length - inFlight.done),
      aborted,
    )
    if (bytesWritten <= 0) throw new Error('log write made no progress')
    inFlight.done += bytesWritten
    written += bytesWritten
  }
  return written
}

/** The last `count` lines of a text. */
export function tailLines(text, count) {
  if (count <= 0) return []
  const lines = text.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  return lines.slice(-count)
}

function readTail(file, count) {
  const fd = openSync(file, 'r')
  try {
    // After a truncate, retry from the new EOF once; a second truncate must not hide rotations.
    return readTailSnapshot(fd, count) ?? readTailSnapshot(fd, count) ?? ''
  } finally {
    closeSync(fd)
  }
}

function readTailSnapshot(fd, count) {
  const stat = fstatSync(fd)
  if (!stat.isFile()) throw new Error('log is not a file')
  const chunks = []
  let remaining = Math.trunc(count) || Infinity
  for (let end = stat.size; end > 0;) {
    const start = Math.max(0, end - TAIL_BLOCK)
    const chunk = Buffer.allocUnsafe(end - start)
    for (let offset = 0; offset < chunk.length;) {
      const read = readSync(fd, chunk, offset, chunk.length - offset, start + offset)
      if (read === 0) return undefined
      offset += read
    }
    if (end === stat.size && chunk.at(-1) === 10) remaining += 1
    let newline = chunk.length
    while (newline > 0) {
      newline = chunk.lastIndexOf(10, newline - 1)
      if (newline < 0) break
      remaining -= 1
      if (remaining === 0) break
    }
    chunks.push(remaining === 0 ? chunk.subarray(newline + 1) : chunk)
    if (remaining === 0) break
    end = start
  }
  // A UTF-8 code point can span blocks, but cannot contain the LF delimiter.
  return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks.reverse())).toString('utf8')
}

export class LogFile {
  #dir
  #file
  #limit
  #maxBufferBytes
  #flushIntervalMs
  #redact
  #now
  #rests = new Map()
  #queue = []
  #head = 0
  #queuedBytes = 0
  #droppedLines = 0
  #timer
  #timerImmediate = false
  #flushing = null
  #inFlight = null
  #syncEpoch = 0
  #exitHooked = false
  #exiting = false
  #closed = false
  #broken = false
  #onExit = () => {
    this.#exiting = true
    this.#exitHooked = false
    this.flush()
  }

  /**
   * @param {{
   *   dir: string,
   *   limit?: number,
   *   redact?: (text: string) => string,
   *   now?: () => Date,
   *   maxBufferBytes?: number,
   *   flushIntervalMs?: number,
   * }} options
   */
  constructor({
    dir,
    limit = LOG_LIMIT,
    redact = redactor(),
    now = () => new Date(),
    maxBufferBytes = LOG_BUFFER_LIMIT,
    flushIntervalMs = FLUSH_INTERVAL_MS,
  }) {
    this.#dir = dir
    this.#file = join(dir, logNames()[0])
    this.#limit = limit
    this.#maxBufferBytes = Math.max(0, maxBufferBytes)
    this.#flushIntervalMs = Math.max(0, flushIntervalMs)
    this.#redact = redact
    this.#now = now
  }

  get dir() { return this.#dir }

  /** Redacts sensitive tokens, keys and home paths using this log's redactor. */
  redact(text) { return this.#redact(String(text)) }

  /** Buffers the whole lines of a chunk for async disk flush, each with time and source. */
  write(source, chunk, { redacted = false } = {}) {
    if (this.#closed || this.#broken) return
    const previous = this.#rests.get(source) ?? ''
    const { lines, rest } = splitLines(previous, String(chunk))
    if (rest === '') this.#rests.delete(source)
    else this.#rests.set(source, rest)
    if (lines.length > 0) this.#lines(source, lines, redacted && previous === '', true)
    if (rest !== '') this.#ensureExitHook()
    if (this.#exiting) this.flush()
  }

  /** Flushes incomplete lines and synchronously writes all buffered entries to disk. */
  flush() {
    this.#flushPartials()
    this.flushSync()
  }

  /** Synchronously drains buffered entries to disk; used for close, tail and exit safety. */
  flushSync() {
    this.#clearTimer()
    this.#syncEpoch += 1
    if (this.#broken) {
      this.#clearBuffer()
      this.#maybeRemoveExitHook()
      return
    }
    if (!this.#hasPending()) {
      this.#maybeRemoveExitHook()
      return
    }
    let fd
    try {
      withTransientSyncRetries(() => mkdirSync(this.#dir, { recursive: true }))
      fd = withTransientSyncRetries(() => openSync(this.#file, 'a'))
      let size = withTransientSyncRetries(() => fstatSync(fd)).size
      let canRotate = this.#flushing === null
      size += this.#writeInFlightSync(fd)
      while (this.#hasPending()) {
        const batch = this.#takeBatch(size, canRotate)
        if (batch.rotateFirst) {
          closeSync(fd)
          fd = undefined
          // Another process can still hold main.log open (the one that relaunched this one);
          // then the file grows past the limit until the next start.
          try { rotate(this.#dir) } catch { canRotate = false }
          fd = withTransientSyncRetries(() => openSync(this.#file, 'a'))
          size = withTransientSyncRetries(() => fstatSync(fd)).size
          continue
        }
        size += writeAllSync(fd, batch.text)
      }
    } catch {
      // A log that cannot be written must not stop the app.
      this.#fail()
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
      this.#maybeRemoveExitHook()
    }
  }

  /** Asynchronously flushes all buffered entries and resolves once disk writes settle. */
  async flushAsync({ partials = false } = {}) {
    if (partials && !this.#closed && !this.#broken) this.#flushPartials()
    this.#clearTimer()
    while (true) {
      if (this.#flushing !== null) {
        await this.#flushing
        continue
      }
      if (this.#broken || this.#closed || !this.#hasPending()) break
      this.#startAsyncFlush()
      await this.#flushing
    }
  }

  /** The last `count` lines across the files, oldest first, redacted. */
  tail(count) {
    this.flush()
    if (count <= 0) return []
    const chunks = []
    let total = 0
    for (const name of logNames()) {
      let content
      try {
        content = readTail(join(this.#dir, name), count - total)
      } catch {
        break
      }
      const lines = tailLines(content, count - total)
      if (lines.length > 0) {
        chunks.push(lines)
        total += lines.length
      }
      if (total >= count) break
    }
    return chunks.reverse().flat().slice(-count).map(this.#redact)
  }

  close() {
    if (this.#closed) return
    this.flush()
    this.#closed = true
    this.#clearTimer()
    this.#removeExitHook()
    this.#syncEpoch += 1
  }

  #hasPending() {
    return this.#inFlight !== null || this.#head < this.#queue.length || this.#droppedLines > 0
  }

  #writeInFlightSync(fd) {
    const inFlight = this.#inFlight
    if (inFlight === null) return 0
    let written = 0
    while (inFlight.done < inFlight.buffer.length) {
      const wrote = withTransientSyncRetries(() => writeSync(fd, inFlight.buffer, inFlight.done, inFlight.buffer.length - inFlight.done))
      if (wrote <= 0) throw new Error('log write made no progress')
      inFlight.done += wrote
      written += wrote
    }
    this.#inFlight = null
    return written
  }

  #aborted(epoch) {
    return this.#syncEpoch !== epoch || this.#closed || this.#broken
  }

  #flushPartials() {
    if (this.#rests.size === 0) return
    for (const [source, rest] of this.#rests) {
      if (rest !== '') this.#lines(source, [rest], false, false)
    }
    this.#rests.clear()
  }

  #lines(source, lines, redacted = false, schedule = true) {
    if (this.#closed || this.#broken || lines.length === 0) return
    for (const line of lines) {
      const body = redacted ? line : this.#redact(line)
      const entry = `${this.#now().toISOString()} [${source}] ${body}\n`
      this.#enqueue(entry, Buffer.byteLength(entry), schedule)
    }
  }

  #enqueue(entry, bytes, schedule) {
    if (this.#maxBufferBytes > 0 && bytes > this.#maxBufferBytes) {
      this.#droppedLines += 1
    } else {
      while (this.#maxBufferBytes > 0 && this.#queuedBytes + bytes > this.#maxBufferBytes && this.#head < this.#queue.length) {
        const oldest = this.#queue[this.#head]
        this.#queue[this.#head] = undefined
        this.#head += 1
        this.#queuedBytes -= oldest.bytes
        this.#droppedLines += 1
      }
      this.#compactQueue()
      this.#queue.push({ text: entry, bytes })
      this.#queuedBytes += bytes
    }
    this.#ensureExitHook()
    if (schedule) this.#scheduleFlush()
  }

  #compactQueue() {
    if (this.#head === 0) return
    if (this.#head === this.#queue.length) {
      this.#queue = []
      this.#head = 0
    } else if (this.#head >= 1024 && this.#head * 2 >= this.#queue.length) {
      this.#queue = this.#queue.slice(this.#head)
      this.#head = 0
    }
  }

  #takeBatch(currentSize, canRotate) {
    const parts = []
    let bytes = 0
    if (this.#droppedLines > 0) {
      const marker = `${this.#now().toISOString()} [logs] ... dropped ${String(this.#droppedLines)} log line(s) (buffer limit reached)\n`
      const markerBytes = Buffer.byteLength(marker)
      if (canRotate && shouldRotate(currentSize, markerBytes, this.#limit)) {
        return { rotateFirst: true, text: '', bytes: 0 }
      }
      this.#droppedLines = 0
      parts.push(marker)
      bytes += markerBytes
    }
    while (this.#head < this.#queue.length) {
      const item = this.#queue[this.#head]
      if (canRotate && shouldRotate(currentSize + bytes, item.bytes, this.#limit)) {
        if (parts.length === 0) return { rotateFirst: true, text: '', bytes: 0 }
        break
      }
      this.#queue[this.#head] = undefined
      this.#head += 1
      this.#queuedBytes -= item.bytes
      parts.push(item.text)
      bytes += item.bytes
    }
    this.#compactQueue()
    return { rotateFirst: false, text: parts.length === 1 ? parts[0] : parts.join(''), bytes }
  }

  #scheduleFlush() {
    if (this.#exiting || this.#flushing !== null || this.#closed || this.#broken || !this.#hasPending()) return
    const urgent = this.#queuedBytes >= FLUSH_HIGH_WATER || this.#droppedLines > 0
    if (this.#timer !== undefined) {
      if (!urgent || this.#timerImmediate) return
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    if (urgent || this.#flushIntervalMs === 0) {
      this.#timerImmediate = true
      this.#timer = setImmediate(() => {
        this.#timer = undefined
        this.#timerImmediate = false
        this.#startAsyncFlush()
      })
      this.#timer.unref?.()
    } else {
      this.#timerImmediate = false
      this.#timer = setTimeout(() => {
        this.#timer = undefined
        this.#startAsyncFlush()
      }, this.#flushIntervalMs)
      this.#timer.unref?.()
    }
  }

  #clearTimer() {
    if (this.#timer === undefined) return
    if (this.#timerImmediate) clearImmediate(this.#timer)
    else clearTimeout(this.#timer)
    this.#timer = undefined
    this.#timerImmediate = false
  }

  #startAsyncFlush() {
    if (this.#flushing !== null || this.#broken || this.#closed || !this.#hasPending()) return
    this.#clearTimer()
    this.#flushing = this.#runAsyncFlush()
  }

  async #runAsyncFlush() {
    const epoch = this.#syncEpoch
    const aborted = () => this.#aborted(epoch)
    let fh
    try {
      await withTransientRetries(() => mkdir(this.#dir, { recursive: true }), aborted)
      if (aborted()) return
      fh = await withTransientRetries(() => open(this.#file, 'a'), aborted)
      if (aborted()) return
      let size = (await withTransientRetries(() => fh.stat(), aborted)).size
      if (aborted()) return
      let canRotate = true
      while (this.#hasPending() && !aborted()) {
        if (this.#inFlight !== null) {
          const inFlight = this.#inFlight
          size += await writeAllAsync(fh, inFlight, aborted)
          if (inFlight.done === inFlight.buffer.length) this.#inFlight = null
          continue
        }
        const batch = this.#takeBatch(size, canRotate)
        if (batch.rotateFirst) {
          const closing = fh
          fh = undefined
          await closing.close()
          if (aborted()) return
          // Another process can still hold main.log open (the one that relaunched this one);
          // then the file grows past the limit until the next start.
          try { await rotateAsync(this.#dir, LOG_FILES, aborted) } catch { canRotate = false }
          if (aborted()) return
          fh = await withTransientRetries(() => open(this.#file, 'a'), aborted)
          if (aborted()) return
          size = (await withTransientRetries(() => fh.stat(), aborted)).size
          continue
        }
        const inFlight = { buffer: Buffer.from(batch.text), done: 0 }
        this.#inFlight = inFlight
        size += await writeAllAsync(fh, inFlight, aborted)
        if (inFlight.done === inFlight.buffer.length) this.#inFlight = null
      }
    } catch {
      // A log that cannot be written must not stop the app.
      if (!aborted()) this.#fail()
    } finally {
      if (fh !== undefined) {
        try { await fh.close() } catch { /* ignore */ }
      }
      this.#flushing = null
      if (!this.#closed && !this.#broken && this.#hasPending()) {
        this.#scheduleFlush()
      } else {
        this.#maybeRemoveExitHook()
      }
    }
  }

  #ensureExitHook() {
    if (this.#exiting || this.#exitHooked || this.#closed || this.#broken) return
    this.#exitHooked = true
    process.once('exit', this.#onExit)
  }

  #removeExitHook() {
    if (!this.#exitHooked) return
    this.#exitHooked = false
    process.off('exit', this.#onExit)
  }

  #maybeRemoveExitHook() {
    if (this.#flushing === null && !this.#hasPending() && this.#rests.size === 0) this.#removeExitHook()
  }

  #clearBuffer() {
    this.#queue = []
    this.#head = 0
    this.#queuedBytes = 0
    this.#droppedLines = 0
    this.#inFlight = null
    this.#rests.clear()
  }

  #fail() {
    this.#broken = true
    this.#clearTimer()
    this.#clearBuffer()
    this.#removeExitHook()
  }
}

/**
 * Copies everything the main process writes to stdout and stderr into the log.
 * @returns {{ stdout: (text: string) => void, stderr: (text: string) => void }} writers that bypass the log
 */
export function captureStdio(log, streams = { stdout: process.stdout, stderr: process.stderr }) {
  const raw = {}
  for (const [name, stream] of Object.entries(streams)) {
    // A pipe whose reader went away fails a write later, as an 'error' event; unheard, it
    // would be an uncaught exception, whose own logging fails the same way again (#2171).
    stream.on?.('error', () => { /* no console */ })
    const write = stream.write.bind(stream)
    raw[name] = (text) => { try { write(text) } catch { /* no console */ } }
    stream.write = (chunk, encoding, callback) => {
      log.write('main', typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8'))
      try {
        return write(chunk, encoding, callback)
      } catch {
        // A packaged app on Windows can have no console behind stdout.
        return true
      }
    }
  }
  return raw
}
