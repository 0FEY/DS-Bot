// main.log: the main process's console output and the Host's, in the app's own userData
// (%APPDATA%\DS Bot\logs on Windows), redacted before it is written and kept to three
// files of 2 MB (docs/plans/2026-10-26-windows-onboarding.md §3).
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeSync } from 'node:fs'
import { mkdir, open, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const LOG_LIMIT = 2 * 1024 * 1024
export const LOG_FILES = 3
export const LOG_BUFFER_LIMIT = 2 * 1024 * 1024
const FLUSH_INTERVAL_MS = 30
const FLUSH_HIGH_WATER = 64 * 1024
const ASYNC_WRITE_CHUNK = 64 * 1024
// A line without its end (a progress line redrawn with \r) is written once it gets this long.
const PARTIAL_MAX = 8 * 1024
const TAIL_BLOCK = 16 * 1024
const QUIT_FLUSH_WAIT_MS = 2_000
const CLOSED_DRAIN_RETRIES = 5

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

const TRANSIENT_LOG_ERRORS = new Set(['EBUSY', 'EAGAIN', 'EACCES', 'EPERM', 'EMFILE', 'ENFILE'])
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

function writeAllSync(fd, buffer) {
  if (buffer.length === 0) return 0
  // writeSync may take only part of a buffer; the rest of the batch must still reach the file.
  for (let done = 0; done < buffer.length;) {
    let wrote
    try {
      wrote = withTransientSyncRetries(() => writeSync(fd, buffer, done, buffer.length - done))
    } catch (error) {
      error.logBytesWritten = done
      throw error
    }
    if (wrote <= 0) {
      const error = new Error('log write made no progress')
      error.logBytesWritten = done
      throw error
    }
    done += wrote
  }
  return buffer.length
}

function batchBuffer(parts) {
  if (parts.length === 1) return typeof parts[0] === 'string' ? Buffer.from(parts[0]) : parts[0]
  return Buffer.concat(parts.map(part => typeof part === 'string' ? Buffer.from(part) : part))
}

async function writeAllAsync(fh, inFlight, abandoned) {
  let written = 0
  while (inFlight.done < inFlight.buffer.length) {
    if (abandoned()) return written
    // Mark the exact chunk as submitted before libuv receives it: while this write is
    // unresolved, sync flush must never write those bytes a second time.
    const end = Math.min(inFlight.done + ASYNC_WRITE_CHUNK, inFlight.buffer.length)
    inFlight.submittedEnd = end
    inFlight.writingNow = true
    let result
    try {
      result = await fh.write(inFlight.buffer, inFlight.done, end - inFlight.done)
    } finally {
      inFlight.writingNow = false
    }
    const { bytesWritten } = result
    if (bytesWritten <= 0) throw new Error('log write made no progress')
    inFlight.done += bytesWritten
    written += bytesWritten
  }
  return written
}

function persistedPrefixLength(disk, inFlight) {
  const start = inFlight.startSize ?? Math.max(0, disk.length - inFlight.buffer.length)
  if (start >= disk.length) return 0
  const length = Math.min(inFlight.buffer.length, disk.length - start)
  let matched = 0
  while (matched < length && disk[start + matched] === inFlight.buffer[matched]) matched += 1
  return matched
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
  #retryTimer
  #retryWait = null
  #retryResolve
  #retryDelayMs = 25
  #closedDrainFailures = 0
  #flushing = null
  #inFlight = null
  #syncEpoch = 0
  #exitHooked = false
  #exiting = false
  #skipExitSyncFlush = false
  #closed = false
  #broken = false
  #onExit = () => {
    this.#exiting = true
    this.#exitHooked = false
    if (this.#skipExitSyncFlush) return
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

  /** Whether any queued, partial or in-flight log data has not yet settled on disk. */
  hasPending() {
    if (this.#broken) return false
    return this.#flushing !== null || this.#hasPending() || this.#rests.size > 0
  }

  /** Synchronously drains buffered entries when no unresolved async OS write owns them. */
  flushSync() {
    this.#clearTimer()
    if (this.#broken) {
      this.#clearBuffer()
      return
    }
    if (this.#skipExitSyncFlush) return
    if (!this.#hasPending()) return
    // An unresolved OS write owns everything after it. Writing even one later byte here
    // can pass a short write in the kernel and tear that line irreversibly.
    if (!this.#inFlightSyncReady()) return
    this.#syncEpoch += 1
    let fd
    try {
      withTransientSyncRetries(() => mkdirSync(this.#dir, { recursive: true }))
      fd = withTransientSyncRetries(() => openSync(this.#file, 'a'))
      let size = withTransientSyncRetries(() => fstatSync(fd)).size
      let canRotate = this.#flushing === null
      size += this.#writeInFlightSync(fd)
      if (this.#inFlight !== null) return
      while (this.#head < this.#queue.length || this.#droppedLines > 0) {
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
        try {
          size += writeAllSync(fd, batch.buffer)
        } catch (error) {
          if (transientLogError(error)) {
            const wrote = error.logBytesWritten ?? 0
            const midLine = wrote > 0 ? batch.buffer[wrote - 1] !== 10 : batch.continuation
            this.#requeueFrontBuffer(batch.buffer.subarray(wrote), { midLine })
          }
          throw error
        }
      }
      if (!this.#hasPending()) {
        this.#clearRetryTimer()
        this.#retryDelayMs = 25
      }
    } catch (error) {
      // A transient lock is retried in the background; only permanent filesystem
      // errors disable logging. Either way the app itself must continue.
      if (transientLogError(error)) this.#scheduleRetry()
      else this.#fail()
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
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
      if (this.#broken || this.#skipExitSyncFlush || !this.#hasPending()) break
      if (this.#retryWait !== null) {
        await this.#retryWait
        continue
      }
      this.#startAsyncFlush()
      await this.#flushing
    }
  }

  /** The last `count` lines across the files, oldest first, redacted. */
  tail(count) {
    this.#flushPartials()
    if (count <= 0) return []
    if (this.#inFlight?.writingNow === true && !this.#exiting) return this.#tailDuringWrite(count)
    this.flushSync()
    const chunks = []
    let total = 0
    for (const name of logNames()) {
      let content
      try {
        content = readTail(join(this.#dir, name), count - total)
      } catch {
        // Rotation moves one slot at a time; any slot can be missing for a moment.
        continue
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

  #tailDuringWrite(count) {
    let disk = Buffer.alloc(0)
    try { disk = readFileSync(this.#file) } catch { /* rotation or a missing log reads as empty */ }
    const parts = [disk]
    const inFlight = this.#inFlight
    if (inFlight !== null) {
      const persisted = persistedPrefixLength(disk, inFlight)
      parts.push(inFlight.buffer.subarray(persisted))
    }
    parts.push(Buffer.from(this.#pendingQueueText()))
    const lines = tailLines(Buffer.concat(parts).toString('utf8'), count)
    if (lines.length >= count) return lines.map(this.#redact)

    const chunks = []
    let total = lines.length
    for (const name of logNames().slice(1)) {
      let content
      try {
        content = readTail(join(this.#dir, name), count - total)
      } catch {
        continue
      }
      const older = tailLines(content, count - total)
      if (older.length > 0) {
        chunks.push(older)
        total += older.length
      }
      if (total >= count) break
    }
    return [...chunks.reverse().flat(), ...lines].slice(-count).map(this.#redact)
  }

  close() {
    if (this.#closed) return
    this.#flushPartials()
    this.#closed = true
    this.flushSync()
    this.#clearTimer()
    this.#clearRetryTimer()
    this.#removeExitHook()
  }

  #hasPending() {
    return this.#inFlight !== null || this.#head < this.#queue.length || this.#droppedLines > 0
  }

  #inFlightSyncReady() {
    const inFlight = this.#inFlight
    if (inFlight?.writingNow !== true) return true
    if (!this.#exiting && !this.#closed) return false
    let disk = Buffer.alloc(0)
    try {
      disk = readFileSync(this.#file)
    } catch {
      if (!this.#exiting) return false
    }
    const persisted = persistedPrefixLength(disk, inFlight)
    if (this.#exiting) {
      // The event loop will not tick again: flush everything past the matched on-disk prefix
      // so crash traces and trailing lines are never silently dropped at process exit.
      inFlight.done = Math.max(inFlight.done, persisted)
      return true
    }
    const submittedEnd = Math.min(Math.max(inFlight.done, inFlight.submittedEnd), inFlight.buffer.length)
    if (persisted < submittedEnd) return false
    inFlight.done = Math.max(inFlight.done, submittedEnd)
    return true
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
    return this.#syncEpoch !== epoch || this.#broken || this.#skipExitSyncFlush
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
        const evictIndex = this.#queue[this.#head].continuation === true ? this.#head + 1 : this.#head
        if (evictIndex >= this.#queue.length) break
        const oldest = this.#queue[evictIndex]
        if (evictIndex === this.#head) {
          this.#queue[this.#head] = undefined
          this.#head += 1
        } else {
          this.#queue.splice(evictIndex, 1)
        }
        this.#queuedBytes -= oldest.bytes
        this.#droppedLines += 1
      }
      if (this.#maxBufferBytes > 0 && this.#queuedBytes + bytes > this.#maxBufferBytes) {
        this.#droppedLines += 1
      } else {
        this.#compactQueue()
        this.#queue.push({ text: entry, bytes })
        this.#queuedBytes += bytes
      }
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

  #unshiftItem(item) {
    if (this.#head > 0) {
      this.#head -= 1
      this.#queue[this.#head] = item
    } else {
      this.#queue.unshift(item)
    }
    this.#queuedBytes += item.bytes
  }

  #requeueFrontBuffer(buffer, { midLine = false } = {}) {
    if (buffer.length === 0) return
    if (midLine) {
      const newline = buffer.indexOf(10)
      if (newline >= 0 && newline + 1 < buffer.length) {
        this.#unshiftItem({ buffer: Buffer.from(buffer.subarray(newline + 1)), bytes: buffer.length - (newline + 1), continuation: false })
        this.#unshiftItem({ buffer: Buffer.from(buffer.subarray(0, newline + 1)), bytes: newline + 1, continuation: true })
        return
      }
    }
    this.#unshiftItem({ buffer: Buffer.from(buffer), bytes: buffer.length, continuation: midLine })
  }

  #pendingQueueText() {
    const parts = []
    let start = this.#head
    if (start < this.#queue.length && this.#queue[start].continuation === true) {
      const item = this.#queue[start]
      parts.push(item.buffer === undefined ? item.text : item.buffer.toString('utf8'))
      start += 1
    }
    if (this.#droppedLines > 0) {
      parts.push(`${this.#now().toISOString()} [logs] ... dropped ${String(this.#droppedLines)} log line(s) (buffer limit reached)\n`)
    }
    for (let index = start; index < this.#queue.length; index += 1) {
      const item = this.#queue[index]
      parts.push(item.buffer === undefined ? item.text : item.buffer.toString('utf8'))
    }
    return parts.join('')
  }

  #takeBatch(currentSize, canRotate) {
    const parts = []
    let bytes = 0
    let continuation = false
    // A half-written line must finish in the current file before any rotation or drop marker.
    if (this.#head < this.#queue.length && this.#queue[this.#head].continuation === true) {
      const item = this.#queue[this.#head]
      this.#queue[this.#head] = undefined
      this.#head += 1
      this.#queuedBytes -= item.bytes
      parts.push(item.buffer ?? item.text)
      bytes += item.bytes
      continuation = true
    }
    if (this.#droppedLines > 0) {
      const marker = `${this.#now().toISOString()} [logs] ... dropped ${String(this.#droppedLines)} log line(s) (buffer limit reached)\n`
      const markerBytes = Buffer.byteLength(marker)
      if (canRotate && shouldRotate(currentSize + bytes, markerBytes, this.#limit)) {
        if (parts.length === 0) return { rotateFirst: true, buffer: Buffer.alloc(0), bytes: 0, continuation: false }
        this.#compactQueue()
        return { rotateFirst: false, buffer: batchBuffer(parts), bytes, continuation }
      }
      this.#droppedLines = 0
      parts.push(marker)
      bytes += markerBytes
    }
    while (this.#head < this.#queue.length) {
      const item = this.#queue[this.#head]
      if (canRotate && shouldRotate(currentSize + bytes, item.bytes, this.#limit)) {
        if (parts.length === 0) return { rotateFirst: true, buffer: Buffer.alloc(0), bytes: 0, continuation: false }
        break
      }
      this.#queue[this.#head] = undefined
      this.#head += 1
      this.#queuedBytes -= item.bytes
      parts.push(item.buffer ?? item.text)
      bytes += item.bytes
    }
    this.#compactQueue()
    return { rotateFirst: false, buffer: batchBuffer(parts), bytes, continuation }
  }

  #scheduleFlush() {
    if (this.#exiting || this.#skipExitSyncFlush || this.#flushing !== null || this.#retryWait !== null || this.#closed || this.#broken || !this.#hasPending()) return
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

  #scheduleRetry() {
    if (this.#retryWait !== null || this.#exiting || this.#skipExitSyncFlush || this.#broken || !this.#hasPending()) return
    if (this.#closed) {
      if (this.#closedDrainFailures >= CLOSED_DRAIN_RETRIES) {
        this.#fail()
        return
      }
      this.#closedDrainFailures += 1
    }
    const delay = this.#retryDelayMs
    this.#retryDelayMs = Math.min(5000, this.#retryDelayMs * 2)
    this.#retryWait = new Promise((resolve) => {
      this.#retryResolve = resolve
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = undefined
        this.#retryWait = null
        this.#retryResolve = undefined
        resolve()
        this.#startAsyncFlush()
      }, delay)
      this.#retryTimer.unref?.()
    })
  }

  #clearRetryTimer() {
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    const resolve = this.#retryResolve
    this.#retryWait = null
    this.#retryResolve = undefined
    resolve?.()
  }

  #startAsyncFlush() {
    if (this.#flushing !== null || this.#broken || this.#skipExitSyncFlush || !this.#hasPending()) return
    this.#clearRetryTimer()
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
          if (inFlight.done === inFlight.buffer.length && this.#inFlight === inFlight) this.#inFlight = null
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
        const inFlight = { buffer: batch.buffer, done: 0, submittedEnd: 0, writingNow: false, startSize: size }
        this.#inFlight = inFlight
        size += await writeAllAsync(fh, inFlight, aborted)
        if (inFlight.done === inFlight.buffer.length && this.#inFlight === inFlight) this.#inFlight = null
      }
    } catch (error) {
      // Transient lock and resource errors keep their bounded queue and are retried
      // with backoff; permanent filesystem errors are the only ones that disable logging.
      if (transientLogError(error)) this.#scheduleRetry()
      else if (!aborted()) this.#fail()
    } finally {
      if (fh !== undefined) {
        try { await fh.close() } catch { /* ignore */ }
      }
      if (!this.#hasPending()) {
        this.#retryDelayMs = 25
        this.#closedDrainFailures = 0
      }
      this.#flushing = null
      if (!this.#closed && !this.#broken && this.#hasPending()) this.#scheduleFlush()
    }
  }

  /**
   * Disarms the synchronous process `exit` flush fallback and stops further JS flush retries,
   * used when a bounded graceful-quit drain already timed out on a stalled disk so shutdown
   * cannot block on synchronous disk I/O or retry loops.
   */
  abandonSyncFlushOnExit() {
    this.#skipExitSyncFlush = true
    this.#syncEpoch += 1
    this.#clearTimer()
    this.#clearRetryTimer()
    this.#removeExitHook()
  }

  #ensureExitHook() {
    if (this.#exiting || this.#exitHooked || this.#closed || this.#broken || this.#skipExitSyncFlush) return
    this.#exitHooked = true
    process.once('exit', this.#onExit)
  }

  #removeExitHook() {
    if (!this.#exitHooked) return
    this.#exitHooked = false
    process.off('exit', this.#onExit)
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
    this.#clearRetryTimer()
    this.#clearBuffer()
  }
}

/**
 * Holds a controlled quit during `before-quit` for asynchronous log writes when anything is
 * pending, and keeps `will-quit` non-preventing so one-shot shutdown and updater hooks run only
 * once at real exit. The wait is bounded so a stalled disk cannot keep the app open in JS.
 */
export function flushBeforeQuit(app, log, { timeoutMs = QUIT_FLUSH_WAIT_MS } = {}) {
  /** @type {'idle' | 'draining' | 'settled' | 'timed-out'} */
  let state = 'idle'
  /** @type {Promise<boolean> | null} */
  let draining = null

  const drain = () => {
    if (state === 'settled') return Promise.resolve(true)
    if (state === 'timed-out') return Promise.resolve(false)
    if (draining !== null) return draining
    if (!log.hasPending()) {
      state = 'settled'
      return Promise.resolve(true)
    }
    state = 'draining'
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
    })
    const flushing = log.flushAsync({ partials: true }).then(() => true, () => true)
    draining = Promise.race([flushing, timeout]).then((done) => {
      clearTimeout(timer)
      draining = null
      if (done) {
        state = 'settled'
      } else {
        state = 'timed-out'
        log.abandonSyncFlushOnExit?.()
      }
      return done
    })
    return draining
  }

  app.on('before-quit', (event) => {
    if (event?.defaultPrevented) return
    if (state === 'draining') {
      // Hold any duplicate quit arriving while the bounded async flush is still in flight.
      event?.preventDefault?.()
      return
    }
    if (state === 'settled' || state === 'timed-out') return
    if (!log.hasPending()) return
    if (typeof event?.preventDefault !== 'function') {
      log.flush()
      return
    }
    event.preventDefault()
    void drain().then(() => { app.quit() })
  })

  app.on('will-quit', () => {
    if (state === 'timed-out') return
    log.flush()
  })

  return { drain }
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
