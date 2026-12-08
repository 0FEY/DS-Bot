// The ledger: what is said in a conversation between Bots, kept by DS Bot itself. Each
// conversation has one book, a file that is only ever appended to, one record per line,
// oldest first. A record is written to its book before anything reads or delivers it; a
// change to it (delivered, answered) is a record of its own, so no line is rewritten.
//
//   <home>/ledger/<book>.jsonl
//
// A book is read whole the first time it is used and then kept in memory, so the
// readers that draw a conversation can stay synchronous. Writes go out in order, one
// queue per book. A window that only reads the team follows the file another host
// writes: it reads a book again when the file has grown.
import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFile, link, mkdir, open as openFile, readdir, readFile, rm, stat, truncate, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { replaceFile, syncDir, syncDirSync, syncFile, writeFileFlushed, writeFileFlushedSync } from './files.js'
import { pidAlive } from './home-lock.js'
import { searchTextFor } from './search-text.js'

const SEARCH_MAX = 20
const MAX_BOOKS = 32
const MAX_BYTES = 32 * 1024 * 1024
const LEDGER_CONCURRENCY = 8
// `bookFile()` hashes non-plain book ids into 32-char lowercase hex stems; directory-scan
// `preload()` skips those stems so it never caches a file under its hash instead of its real id.
const HASHED_BOOK_STEM = /^[0-9a-f]{32}$/

async function eachLimited(items, limit, work) {
  if (items.length === 0) return
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

// Kernel-atomic non-overwriting file creation for first-time ledger book imports:
// writes the complete book to a unique temp file, then hardlinks it into place so
// neither sync `open()` nor async `openAsync()` can ever clobber an existing book
// or an in-flight `append()`. Falls back to a recoverable exclusive `.import.lock`
// + atomic rename only on filesystems where hardlinks are unsupported.
// Returns `'created'` if this call created `target`, `'exists'` if `target` already
// exists on disk, or `'contended'` if another live importer currently holds the lock
// while `target` does not yet exist.
const LINK_UNSUPPORTED = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'])
const IMPORT_LOCK_STALE_MS = 30_000
const IMPORT_LOCK_ASYNC_RETRIES = 5
const IMPORT_LOCK_RETRY_MS = 20
// Tracks `.import.lock` tokens currently held by this process so a concurrent
// sync `open()` racing with an in-flight `openAsync()` recognizes live ownership
// rather than treating its own pid as a crashed process.
/** @type {Map<string, Set<string>>} */
const activeImportLocks = new Map()

function trackImportLock(lock, token) {
  let set = activeImportLocks.get(lock)
  if (set === undefined) {
    set = new Set()
    activeImportLocks.set(lock, set)
  }
  set.add(token)
}
function untrackImportLock(lock, token) {
  const set = activeImportLocks.get(lock)
  if (set === undefined) return
  set.delete(token)
  if (set.size === 0) activeImportLocks.delete(lock)
}
function hasOtherActiveImportLock(lock, ownToken) {
  const set = activeImportLocks.get(lock)
  if (set === undefined) return false
  for (const token of set) if (token !== ownToken) return true
  return false
}

function classifyImportLock(lock, raw, mtimeMs, ownToken, now = Date.now()) {
  const mtimeAge = Number.isFinite(mtimeMs) ? now - mtimeMs : Infinity
  let holder = null
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object') holder = parsed
    } catch { /* corrupt or partial */ }
  }
  if (holder === null) {
    if (hasOtherActiveImportLock(lock, ownToken)) return 'live'
    return mtimeAge >= IMPORT_LOCK_STALE_MS ? 'stale' : 'live'
  }
  if (typeof holder.token === 'string' && holder.token !== ownToken && activeImportLocks.get(lock)?.has(holder.token)) return 'live'
  const holderTimeAge = Number.isFinite(holder.time) ? now - holder.time : -Infinity
  const age = Math.max(mtimeAge, holderTimeAge)
  if (holder.host === hostname()) {
    if (holder.pid === process.pid) return 'stale'
    if (!pidAlive(holder.pid)) return 'stale'
    return age >= IMPORT_LOCK_STALE_MS ? 'stale' : 'live'
  }
  return age >= IMPORT_LOCK_STALE_MS ? 'stale' : 'live'
}

function tryClearStaleImportLockSync(lock, ownToken) {
  let raw
  let mtimeMs
  try {
    raw = readFileSync(lock, 'utf8')
    mtimeMs = statSync(lock).mtimeMs
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  if (classifyImportLock(lock, raw, mtimeMs, ownToken) !== 'stale') return false
  try {
    if (readFileSync(lock, 'utf8') !== raw) return false
    unlinkSync(lock)
    return true
  } catch (error) {
    return error?.code === 'ENOENT'
  }
}

async function tryClearStaleImportLockAsync(lock, ownToken) {
  let raw
  let mtimeMs
  try {
    raw = await readFile(lock, 'utf8')
    mtimeMs = (await stat(lock)).mtimeMs
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  if (classifyImportLock(lock, raw, mtimeMs, ownToken) !== 'stale') return false
  try {
    if (await readFile(lock, 'utf8') !== raw) return false
    await unlink(lock)
    return true
  } catch (error) {
    return error?.code === 'ENOENT'
  }
}

function createExclusiveSync(target, text) {
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    // Flushed before the link/rename publishes it: after a crash or power loss, a
    // published file whose data never reached the disk can come back empty (#2238).
    // `writeFileFlushedSync` converts the string to a Buffer first because Node 22/24's
    // UTF-8 string fast path (`binding.writeFileUtf8`) silently skips `fsyncSync` even
    // when `flush: true` is passed.
    writeFileFlushedSync(temp, text, 'utf8')
    try {
      linkSync(temp, target)
    } catch (error) {
      if (error?.code === 'EEXIST') return 'exists'
      if (!LINK_UNSUPPORTED.has(error?.code)) throw error
      // On filesystems without hardlink support, serialize via a recoverable
      // exclusive lock file and publish the already-written temp atomically via
      // rename so readers never observe an empty or half-written target.
      const lock = `${target}.import.lock`
      const token = randomUUID()
      const lockBody = JSON.stringify({ pid: process.pid, host: hostname(), time: Date.now(), token })
      let locked = false
      trackImportLock(lock, token)
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            writeFileSync(lock, lockBody, { flag: 'wx' })
            locked = true
            break
          } catch (wxError) {
            if (wxError?.code !== 'EEXIST') throw wxError
            if (existsSync(target)) return 'exists'
            if (!tryClearStaleImportLockSync(lock, token)) {
              return existsSync(target) ? 'exists' : 'contended'
            }
          }
        }
        if (!locked) return existsSync(target) ? 'exists' : 'contended'
        if (existsSync(target)) return 'exists'
        renameSync(temp, target)
        syncDirSync(dirname(target))
        return 'created'
      } finally {
        if (locked) {
          try {
            if (readFileSync(lock, 'utf8') === lockBody) unlinkSync(lock)
          } catch {}
        }
        untrackImportLock(lock, token)
      }
    }
    // The link is a new directory entry: without a directory fsync a power loss can
    // still lose the published book even though its contents reached the disk. This
    // runs outside the link catch so an EPERM it raises is never misread as a
    // filesystem without hardlink support.
    syncDirSync(dirname(target))
    return 'created'
  } finally {
    try { unlinkSync(temp) } catch {}
  }
}

async function createExclusiveAsync(target, text, check = () => {}) {
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    // Flushed before the link/rename publishes it, as in `createExclusiveSync`.
    await writeFileFlushed(temp, text, 'utf8')
    check()
    try {
      await link(temp, target)
    } catch (error) {
      if (error?.code === 'EEXIST') return 'exists'
      if (!LINK_UNSUPPORTED.has(error?.code)) throw error
      check()
      const lock = `${target}.import.lock`
      const token = randomUUID()
      const lockBody = JSON.stringify({ pid: process.pid, host: hostname(), time: Date.now(), token })
      const targetExists = async () => {
        try {
          await stat(target)
          return true
        } catch (statError) {
          if (statError?.code === 'ENOENT') return false
          throw statError
        }
      }
      let locked = false
      trackImportLock(lock, token)
      try {
        for (let attempt = 0; attempt < IMPORT_LOCK_ASYNC_RETRIES; attempt += 1) {
          check()
          try {
            await writeFile(lock, lockBody, { flag: 'wx' })
            locked = true
            break
          } catch (wxError) {
            if (wxError?.code !== 'EEXIST') throw wxError
            if (await targetExists()) return 'exists'
            if (await tryClearStaleImportLockAsync(lock, token)) continue
            if (attempt + 1 < IMPORT_LOCK_ASYNC_RETRIES) {
              await delay(IMPORT_LOCK_RETRY_MS * (attempt + 1))
            }
          }
        }
        if (!locked) return (await targetExists()) ? 'exists' : 'contended'
        check()
        if (await targetExists()) return 'exists'
        // The stat above can go stale across its awaits: the team write lease can be lost
        // and taken over by another host in between, whose own import then creates
        // `target`. rename(2) overwrites silently, so the absence of the target and the
        // lease are re-validated inside replaceFile's zero-yield sync window — the same
        // exclusive moment as the rename itself — where a caller bug or a new writer can
        // no longer slip between the check and the publication.
        const publishGuard = () => {
          check()
          try {
            statSync(target)
            const error = new Error('ds-bot: ledger import target already exists')
            error.code = 'ETARGETEXISTS'
            throw error
          } catch (statError) {
            if (statError?.code === 'ENOENT') return
            throw statError
          }
        }
        try {
          await replaceFile(temp, target, publishGuard, { sync: true })
        } catch (publishError) {
          if (publishError?.code === 'ETARGETEXISTS') return 'exists'
          throw publishError
        }
        await syncDir(dirname(target))
        return 'created'
      } finally {
        if (locked) {
          const current = await readFile(lock, 'utf8').catch(() => '')
          if (current === lockBody) await unlink(lock).catch(() => {})
        }
        untrackImportLock(lock, token)
      }
    }
    // A new directory entry needs a directory fsync, as in `createExclusiveSync`;
    // outside the link catch so its EPERM is never misread as missing hardlink support.
    await syncDir(dirname(target))
    return 'created'
  } finally {
    await unlink(temp).catch(() => {})
  }
}

// A file name for a book: readable when the id is plain, hashed when it is not.
// The parent directory of every entry `mkdir(dir, { recursive: true })` creates, from
// the deepest (`dirname(dir)`) up to the parent of the first created directory. Each of
// these directories must fsync before the chain it created is crash-durable: syncing the
// parent of `created` alone leaves the entries between it and `dir` unpublished.
const mkdirChainOf = (dir, created) => {
  const chain = []
  let current = dir
  for (;;) {
    if (current === created) {
      chain.push(dirname(created))
      break
    }
    const parent = dirname(current)
    chain.push(parent)
    if (parent === current) break
    current = parent
  }
  return chain
}

export const bookFile = (book) => {
  const safe = /^[\w-]{1,160}$/.test(book) ? book : createHash('sha256').update(String(book)).digest('hex').slice(0, 32)
  return `${safe}.jsonl`
}

// Records oldest first. A line cut by an interruption is not a record.
export const parseBook = (text) => {
  const records = []
  for (const row of String(text ?? '').split('\n')) {
    if (row === '') continue
    try {
      const record = JSON.parse(row)
      if (record !== null && typeof record === 'object') records.push(record)
    } catch { /* half-written */ }
  }
  return records
}

export function install(rt) {
  const dir = join(rt.home, 'ledger')
  const pathOf = book => join(dir, bookFile(book))
  // The ledger directory itself is a directory entry in its parent, and every directory
  // `mkdir(dir, { recursive: true })` creates is one in its own parent: none of them is
  // crash-durable until that parent fsyncs. The chain of directories whose fsync is still
  // owed is instance-level debt — not per-book — because a book must never publish into
  // `dir` while the chain that created `dir` is unconfirmed, no matter which book's write
  // created it. Every writer pays the debt before publishing, and a failed payment stays
  // owed for the next payer (or the same write's retry).
  /** @type {Set<string>} */
  const mkdirDebt = new Set()
  const collectMkdirDebt = (created) => {
    if (created === undefined) return
    for (const parent of mkdirChainOf(dir, created)) mkdirDebt.add(parent)
  }
  // Fsyncs one debt directory and removes it from the debt. An fsync is idempotent, so
  // concurrent payers working the same entry degrade to redundant syscalls, never to a
  // lost confirmation: a payer that fails simply leaves the rest owed.
  const payMkdirDebt = async () => {
    for (const parent of mkdirDebt) {
      await syncDir(parent)
      mkdirDebt.delete(parent)
    }
  }
  const payMkdirDebtSync = () => {
    for (const parent of mkdirDebt) {
      syncDirSync(parent)
      mkdirDebt.delete(parent)
    }
  }
  const mkdirDurableSync = () => {
    const created = mkdirSync(dir, { recursive: true })
    collectMkdirDebt(created)
    payMkdirDebtSync()
  }
  const mkdirDurable = async () => {
    const created = await mkdir(dir, { recursive: true })
    collectMkdirDebt(created)
    await payMkdirDebt()
  }

  // Durability accounting for entries inside the ledger directory. `publishGen` counts
  // every publication of a book file (creation by append, rewrite rename, or an observed
  // foreign creation) and `dirSyncedGen` counts what a completed directory fsync could
  // cover. A generation is captured before each fsync starts: entries published while
  // the fsync runs count as unconfirmed even if that fsync happened to flush them, and
  // their publishers own their own confirmation. The debt survives the cache and the
  // write queue: a publication whose fsync failed stays owed after the write step ends,
  // and no later confirmation, dedupe short-circuit, or import reports success before
  // the barrier is paid.
  let publishGen = 0
  let dirSyncedGen = 0
  const notePublish = () => { publishGen += 1 }
  // Runs one ledger-directory fsync and advances the confirmed generation. Concurrent
  // confirmations degrade to redundant fsyncs; nothing is ever marked durable by a
  // fsync that began before the entry existed.
  const syncLedgerDir = async () => {
    const captured = publishGen
    await syncDir(dir)
    if (captured > dirSyncedGen) dirSyncedGen = captured
  }
  const syncLedgerDirSync = () => {
    const captured = publishGen
    syncDirSync(dir)
    if (captured > dirSyncedGen) dirSyncedGen = captured
  }
  const dirSyncOwed = () => publishGen > dirSyncedGen
  // Pays every outstanding durability barrier — the mkdir chain first, then the ledger
  // directory — before a write publishes or reports success. Throws while anything is
  // still owed; the caller's write fails then and must not claim durability.
  const ensureDirSync = async () => {
    await payMkdirDebt()
    if (!dirSyncOwed()) return
    for (let round = 0; round < 4; round += 1) {
      await syncLedgerDir()
      if (!dirSyncOwed()) return
    }
    // Continuous publication can outrun the captures above; one final capture without
    // a concurrent writer in this serialized position settles it.
    await syncLedgerDir()
  }
  // Confirms file contents already written by flushing the book file itself, then pays
  // the directory barriers. Used for lines whose append completed but whose fsync
  // status is unconfirmed: the data is re-confirmed without writing it a second time.
  const confirmBookFile = async (book) => {
    await syncFile(pathOf(book))
    await ensureDirSync()
  }
  // drop() queues an rm behind the same write queue the readers and writers serialize
  // on. While it is in flight or queued, a stat that still sees the file must not be
  // trusted: the file is going away, so readers treat the book as absent and writers
  // treat the next append as a fresh creation (neither may reuse pre-drop cache state).
  const dropInFlight = new Set()
  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const writes = () => rt.readOnly?.() === undefined && (!leaseAware() || rt.teamWriteLease() !== undefined)
  const assertWriteLease = (lease, context) => {
    if (leaseAware()) {
      rt.assertTeamWriteLease(lease, context)
      return
    }
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }

  /** @type {Map<string, { records: object[], bySeq: Map<number, object>, size: number, bytes: number, ino: number, dev: number, readOnly: boolean, torn: boolean, view?: object }>} */
  const books = new Map()
  let totalBytes = 0
  /** @type {Map<string, Promise<unknown>>} */
  const writing = new Map()
  // The last write of each book as it went, failure included, for a caller that must not
  // go on when its record is not on disk.
  /** @type {Map<string, Promise<unknown>>} */
  const lastWrite = new Map()
  /** @type {Map<string, number>} */
  const dropGen = new Map()
  // While a whole-book rewrite (prepend/mergeRecords) is queued, every record `append`
  // or `prepend` adds to memory after that rewrite's call time lands in the rewrite's
  // exclusion set. A rewrite covers exactly what was already on disk or queued before it:
  // its write step reads the live memory minus its exclusions, so a later record is never
  // written twice, and a record an earlier rewrite transformed is matched by position in
  // memory rather than by an object identity the transform may have replaced.
  /** @type {Map<string, Set<Set<object>>>} */
  const activeRewrites = new Map()
  const noteAdded = (book, records) => {
    const set = activeRewrites.get(book)
    if (set === undefined) return
    for (const excluded of set) for (const record of records) excluded.add(record)
  }
  const trackRewrite = (book) => {
    const excluded = new Set()
    let set = activeRewrites.get(book)
    if (set === undefined) {
      set = new Set()
      activeRewrites.set(book, set)
    }
    set.add(excluded)
    const untrack = () => {
      set.delete(excluded)
      if (set.size === 0 && activeRewrites.get(book) === set) activeRewrites.delete(book)
    }
    return { excluded, untrack }
  }
  /** @type {Map<string, (book: string) => object[] | undefined>} */
  const importers = new Map()
  /** @type {Map<string, Promise<object>>} */
  const opening = new Map()
  let disposed = false

  const evict = (keepBook) => {
    if (books.size <= MAX_BOOKS && totalBytes <= MAX_BYTES) return
    for (const [key, entry] of books) {
      if (books.size <= MAX_BOOKS && totalBytes <= MAX_BYTES) break
      if (key === keepBook || writing.has(key)) continue
      books.delete(key)
      totalBytes -= entry.bytes
    }
  }
  const touch = (book, entry) => {
    books.delete(book)
    books.set(book, entry)
  }
  const setBook = (book, entry) => {
    const prev = books.get(book)
    if (prev !== undefined) totalBytes -= prev.bytes
    books.delete(book)
    books.set(book, entry)
    totalBytes += entry.bytes
    evict(book)
  }

  const index = (records) => {
    const bySeq = new Map()
    for (const record of records) if (Number.isInteger(record.seq)) bySeq.set(record.seq, record)
    return bySeq
  }
  // What range and anchorAt look up, built on first use. An append adds to it; anything
  // else that changes the records drops it.
  const note = (view, record, at) => {
    if (Number.isInteger(record.seq)) {
      if (record.seq <= view.last) view.ascending = false
      view.first = Math.min(view.first, record.seq)
      view.last = Math.max(view.last, record.seq)
    }
    if (record.event === 'anchor') {
      if (!view.anchors.has(record.id)) view.anchors.set(record.id, { at, index: view.anchorEntries.length })
      view.anchorEntries.push({ at, id: record.id, from: record.from })
    }
  }
  const viewOf = (entry) => {
    if (entry.view !== undefined) return entry.view
    const view = { ascending: true, first: Infinity, last: -Infinity, anchors: new Map(), anchorEntries: [] }
    entry.records.forEach((record, at) => note(view, record, at))
    entry.view = view
    return view
  }
  const statOf = (book) => {
    try {
      const stat = statSync(pathOf(book))
      return { size: stat.size, ino: stat.ino, dev: stat.dev }
    } catch {
      return undefined
    }
  }
  // What statOf/statOfAsync report while a drop is queued or in flight: nothing. The rm
  // rides the same write queue everything else serializes on, so a file a drop is about
  // to remove (or failed to remove but must still be treated as dropped — the cache
  // generation is already gone) is invisible to readers and writers alike, and the next
  // append correctly treats the book as a fresh creation instead of reusing the dropped
  // generation's size and state.
  const statOfLive = (book) => (dropInFlight.has(book) ? undefined : statOf(book))
  const statOfLiveAsync = async (book) => {
    if (dropInFlight.has(book)) return undefined
    const live = await statOfAsync(book)
    return dropInFlight.has(book) ? undefined : live
  }

  // The first use of a book reads it. A book that does not exist yet starts from what
  // an importer finds of its conversation from before the ledger (writing hosts only).
  function open(book) {
    const known = books.get(book)
    const canWrite = writes()
    // A copy read while another host wrote is stale once this host writes.
    if (known !== undefined && canWrite && !known.readOnly) {
      touch(book, known)
      evict(book)
      return known
    }
    const stat = !canWrite ? statOfLive(book) : undefined
    if (known !== undefined && !canWrite) {
      const currentSize = stat?.size ?? -1
      const sameFile = stat !== undefined && stat.ino !== 0 && stat.ino === known.ino && stat.dev === known.dev
      if ((stat === undefined && known.size === -1) || (!known.torn && sameFile && currentSize === known.size)) {
        touch(book, known)
        evict(book)
        return known
      }
      // Incremental read-only tail: when the same file grew and ended cleanly, read only the appended bytes.
      if (sameFile && currentSize > known.size && known.size > 0 && !known.torn) {
        let fd
        let validTail = false
        try {
          fd = openSync(pathOf(book), 'r')
          const fdStat = fstatSync(fd)
          if (fdStat.ino !== 0 && fdStat.ino === known.ino && fdStat.dev === known.dev && fdStat.size >= known.size) {
            const length = fdStat.size - known.size
            if (length === 0) {
              validTail = true
            } else {
              const tailBuf = Buffer.alloc(length)
              let offset = 0
              while (offset < length) {
                const bytesRead = readSync(fd, tailBuf, offset, length - offset, known.size + offset)
                if (bytesRead === 0) break
                offset += bytesRead
              }
              const chunk = tailBuf.subarray(0, offset)
              const tailText = chunk.toString('utf8')
              const added = parseBook(tailText)
              for (const record of added) {
                known.records.push(record)
                if (Number.isInteger(record.seq)) known.bySeq.set(record.seq, record)
                if (known.view !== undefined) note(known.view, record, known.records.length - 1)
              }
              known.size += offset
              known.bytes += offset
              totalBytes += offset
              if (offset > 0 && chunk[offset - 1] !== 0x0a) known.torn = true
              validTail = true
            }
          }
        } catch {
          // Fall back to a full read below.
        } finally {
          if (fd !== undefined) try { closeSync(fd) } catch {}
        }
        if (validTail) {
          touch(book, known)
          evict(book)
          return known
        }
      }
    }
    let buf
    let text
    let size = -1
    let ino = 0
    let dev = 0
    let fd
    try {
      fd = openSync(pathOf(book), 'r')
      const fileStat = fstatSync(fd)
      ino = fileStat.ino
      dev = fileStat.dev
      buf = readFileSync(fd)
      size = buf.length
      text = buf.toString('utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') rt.warn('ds-bot: ledger %s could not be read: %s', book, error?.message ?? error)
    } finally {
      if (fd !== undefined) try { closeSync(fd) } catch {}
    }
    let records = text === undefined ? [] : parseBook(text)
    let pendingImport
    let skipCache = false
    if (text === undefined) {
      const prefix = book.slice(0, book.indexOf('-') + 1)
      const imported = importers.get(prefix)?.(book)
      if (imported !== undefined && imported.length > 0) {
        records = imported
        if (canWrite) {
          const payload = records.map(record => `${JSON.stringify(record)}\n`).join('')
          let outcome = 'failed'
          try {
            const lease = leaseAware() ? rt.teamWriteLease() : undefined
            assertWriteLease(lease, `ledger:${book}`)
            mkdirDurableSync()
            assertWriteLease(lease, `ledger:${book}`)
            outcome = createExclusiveSync(pathOf(book), payload)
          } catch (error) {
            // A failure after the link/rename still published the book; the unconfirmed
            // entry joins the owed generations as in the async import path.
            notePublish()
            rt.warn('ds-bot: ledger %s could not be started from earlier messages: %s', book, error?.message ?? error)
          }
          if (outcome === 'created') {
            const writtenStat = statOf(book)
            size = writtenStat?.size ?? -1
            ino = writtenStat?.ino ?? 0
            dev = writtenStat?.dev ?? 0
          } else if (outcome === 'exists') {
            // Another path created the book concurrently; discard temp import and
            // read the canonical on-disk book file instead. The foreign creation is a
            // publication this host never confirmed: it joins the owed generations and
            // the directory barrier is paid here, synchronously, before the records are
            // trusted. A barrier failure cannot claim durability — the entry is still
            // cached (the data is genuinely on disk) and confirmations retry the payment.
            notePublish()
            try {
              syncLedgerDirSync()
            } catch (barrierError) {
              rt.warn('ds-bot: ledger %s directory barrier could not be confirmed: %s', book, barrierError?.message ?? barrierError)
            }
            let rereadFd
            try {
              rereadFd = openSync(pathOf(book), 'r')
              const rereadStat = fstatSync(rereadFd)
              ino = rereadStat.ino
              dev = rereadStat.dev
              buf = readFileSync(rereadFd)
              size = buf.length
              text = buf.toString('utf8')
              records = parseBook(text)
            } catch (rereadError) {
              if (rereadError?.code !== 'ENOENT') rt.warn('ds-bot: ledger %s could not be read: %s', book, rereadError?.message ?? rereadError)
              // Never overwrite awaiting legacy history with [] or cache an empty writable entry.
              pendingImport = payload
              skipCache = true
            } finally {
              if (rereadFd !== undefined) try { closeSync(rereadFd) } catch {}
            }
          } else {
            // Lock contention or failed write while target is still missing: keep the
            // imported records in memory for this call without caching an unpersisted
            // writable entry, and require writers to publish the import before appending.
            pendingImport = payload
            skipCache = true
          }
        }
      }
    }
    // An interruption can leave the last line without its end; the next record starts on a
    // line of its own, or it would join the cut one and be lost with it.
    const entry = {
      records,
      bySeq: index(records),
      size,
      bytes: Math.max(size, 0),
      ino,
      dev,
      readOnly: !canWrite,
      torn: buf !== undefined && buf.length > 0 && buf[buf.length - 1] !== 0x0a,
      ...(pendingImport === undefined ? {} : { pendingImport }),
    }
    if (!skipCache) setBook(book, entry)
    return entry
  }

  const statOfAsync = async (book) => {
    try {
      const s = await stat(pathOf(book))
      return { size: s.size, ino: s.ino, dev: s.dev }
    } catch {
      return undefined
    }
  }

  const emptyEntry = () => ({ records: [], bySeq: new Map(), size: -1, bytes: 0, ino: 0, dev: 0, readOnly: !writes(), torn: false })

  // Non-blocking counterpart to `open(book)`: single-flight per book, racing safely
  // with sync `open()`, `append()`, `prepend()`, `mergeRecords()`, and `drop()`.
  async function openAsync(book) {
    if (disposed) return emptyEntry()
    const known = books.get(book)
    const canWrite = writes()
    if (known !== undefined && canWrite && !known.readOnly) {
      touch(book, known)
      evict(book)
      return known
    }
    const inflight = opening.get(book)
    if (inflight !== undefined) return inflight
    const gen = dropGen.get(book) ?? 0
    const job = (async () => {
      const currentKnown = books.get(book)
      const writableNow = writes()
      if (currentKnown !== undefined && writableNow && !currentKnown.readOnly) {
        touch(book, currentKnown)
        evict(book)
        return currentKnown
      }
      const fileStat = !writableNow ? await statOfLiveAsync(book) : undefined
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      if (currentKnown !== undefined && !writableNow && !writes() && books.get(book) === currentKnown) {
        const currentSize = fileStat?.size ?? -1
        const sameFile = fileStat !== undefined && fileStat.ino !== 0 && fileStat.ino === currentKnown.ino && fileStat.dev === currentKnown.dev
        if ((fileStat === undefined && currentKnown.size === -1) || (!currentKnown.torn && sameFile && currentSize === currentKnown.size)) {
          touch(book, currentKnown)
          evict(book)
          return currentKnown
        }
        if (sameFile && currentSize > currentKnown.size && currentKnown.size > 0 && !currentKnown.torn) {
          let fh
          let validTail = false
          try {
            fh = await openFile(pathOf(book), 'r')
            const fdStat = await fh.stat()
            if (!disposed && !writes() && (dropGen.get(book) ?? 0) === gen && books.get(book) === currentKnown
              && !currentKnown.torn
              && fdStat.ino !== 0 && fdStat.ino === currentKnown.ino && fdStat.dev === currentKnown.dev && fdStat.size >= currentKnown.size) {
              const baseSize = currentKnown.size
              const baseCount = currentKnown.records.length
              const baseRecords = currentKnown.records
              const length = fdStat.size - baseSize
              if (length === 0) {
                validTail = true
              } else {
                const tailBuf = Buffer.alloc(length)
                let offset = 0
                while (offset < length) {
                  const { bytesRead } = await fh.read(tailBuf, offset, length - offset, baseSize + offset)
                  if (bytesRead === 0) break
                  offset += bytesRead
                }
                if (offset > 0
                  && !disposed && !writes() && (dropGen.get(book) ?? 0) === gen
                  && books.get(book) === currentKnown
                  && currentKnown.size === baseSize
                  && currentKnown.records === baseRecords
                  && currentKnown.records.length === baseCount
                  && currentKnown.ino === fdStat.ino
                  && currentKnown.dev === fdStat.dev
                  && !currentKnown.torn) {
                  const chunk = tailBuf.subarray(0, offset)
                  const added = parseBook(chunk.toString('utf8'))
                  for (const record of added) {
                    currentKnown.records.push(record)
                    if (Number.isInteger(record.seq)) currentKnown.bySeq.set(record.seq, record)
                    if (currentKnown.view !== undefined) note(currentKnown.view, record, currentKnown.records.length - 1)
                  }
                  currentKnown.size += offset
                  currentKnown.bytes += offset
                  totalBytes += offset
                  if (chunk[offset - 1] !== 0x0a) currentKnown.torn = true
                  validTail = true
                } else if (!disposed && !writes() && (dropGen.get(book) ?? 0) === gen
                  && books.get(book) === currentKnown
                  && currentKnown.ino === fdStat.ino
                  && currentKnown.dev === fdStat.dev
                  && currentKnown.size >= fdStat.size
                  && !currentKnown.torn) {
                  // A concurrent sync open() already tail-read at least up to fdStat.size;
                  // discard our stale tail buffer and reuse the up-to-date cache entry.
                  validTail = true
                }
              }
            }
          } catch {
            // Fall back to a full async read below.
          } finally {
            await fh?.close().catch(() => {})
          }
          if (validTail) {
            if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
            if (!writes() && books.get(book) === currentKnown) {
              touch(book, currentKnown)
              evict(book)
              return currentKnown
            }
            // Host transitioned to writable or cache entry was replaced/evicted while
            // closing the tail handle: fall through to a fresh full read below instead
            // of returning the stale read-only entry.
          }
        }
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      const fullWritable = writes()
      const preFullKnown = books.get(book)
      if (preFullKnown !== undefined && fullWritable && !preFullKnown.readOnly) {
        touch(book, preFullKnown)
        evict(book)
        return preFullKnown
      }
      const preFullSize = preFullKnown?.size ?? -1
      const preFullCount = preFullKnown?.records.length ?? 0
      const preFullRecords = preFullKnown?.records
      const preFullWriting = writing.get(book)
      let buf
      let text
      let size = -1
      let ino = 0
      let dev = 0
      let fh
      try {
        fh = await openFile(pathOf(book), 'r')
        const st = await fh.stat()
        ino = st.ino
        dev = st.dev
        buf = await fh.readFile()
        size = buf.length
        text = buf.toString('utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: ledger %s could not be read: %s', book, error?.message ?? error)
      } finally {
        await fh?.close().catch(() => {})
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      // If a synchronous open/append/prepend/mergeRecords populated or mutated this book
      // (including in-place tail growth on the same cache entry) while we read, keep the
      // live entry — unless a read-only→writable transition invalidated it.
      const racedFull = (live) => {
        if (live === undefined) return false
        if (live !== preFullKnown) return true
        if (live.size !== preFullSize || live.records !== preFullRecords || live.records.length !== preFullCount) return true
        return false
      }
      const liveFallback = (live) => {
        if (live !== undefined) {
          const canWriteNow = writes()
          if (canWriteNow && !live.readOnly) return live
          if (!canWriteNow && live.readOnly && writes() === fullWritable) return live
        }
        return open(book)
      }
      const raced = books.get(book)
      if (racedFull(raced) || writing.get(book) !== preFullWriting || writes() !== fullWritable) {
        return liveFallback(raced)
      }
      let records = text === undefined ? [] : parseBook(text)
      let ranImport = false
      let importAborted = false
      let importQueuedBehind = false
      if (text === undefined) {
        const prefix = book.slice(0, book.indexOf('-') + 1)
        const imported = importers.get(prefix)?.(book)
        if (imported !== undefined && imported.length > 0) {
          records = imported
          if (fullWritable) {
            ranImport = true
            const importLease = leaseAware() ? rt.teamWriteLease() : undefined
            const payload = records.map(record => `${JSON.stringify(record)}\n`).join('')
            const importRun = (writing.get(book) ?? Promise.resolve()).then(async () => {
              if (disposed || (dropGen.get(book) ?? 0) !== gen || !writes() || racedFull(books.get(book))) {
                importAborted = true
                return
              }
              // A file the queued drop is about to remove counts as absent here — the
              // import must not bail out on a file that is going away; but a genuinely
              // existing one aborts the import, and its publication joins the owed
              // generations so confirmations do not claim it durable before it is.
              if (await statOfLiveAsync(book) !== undefined) {
                if (!dropInFlight.has(book)) notePublish()
                importAborted = true
                return
              }
              if (disposed || (dropGen.get(book) ?? 0) !== gen || !writes() || racedFull(books.get(book))) {
                importAborted = true
                return
              }
              await mkdirDurable()
              const guard = () => {
                if (disposed || (dropGen.get(book) ?? 0) !== gen || !writes() || racedFull(books.get(book))) {
                  const err = new Error('ds-bot: ledger import superseded')
                  err.code = 'ESUPERSEDED'
                  throw err
                }
                assertWriteLease(importLease, `ledger:${book}`)
              }
              guard()
              try {
                const outcome = await createExclusiveAsync(pathOf(book), payload, guard)
                if (outcome !== 'created') {
                  // 'exists' means another writer published the book: a publication this
                  // host never confirmed. It joins the owed generations; the barrier is
                  // paid by confirmations and by the next write before either succeeds.
                  if (outcome === 'exists') notePublish()
                  importAborted = true
                  return
                }
              } catch (writeError) {
                // createExclusiveAsync publishes the book before its directory fsync:
                // a failure that late still leaves the entry on disk, unconfirmed by
                // anyone. It joins the owed generations so no confirmation reports the
                // book durable before the barrier is actually paid.
                notePublish()
                if (writeError?.code === 'ESUPERSEDED' || writeError?.code === 'ELOCKLOST' || writeError?.code === 'bot/read-only') {
                  importAborted = true
                  return
                }
                throw writeError
              }
              const writtenStat = await statOfAsync(book)
              size = writtenStat?.size ?? -1
              ino = writtenStat?.ino ?? 0
              dev = writtenStat?.dev ?? 0
            })
            const current = importRun.catch((error) => {
              importAborted = true
              rt.warn('ds-bot: ledger %s could not be started from earlier messages: %s', book, error?.message ?? error)
            }).finally(() => {
              if (writing.get(book) === current) {
                writing.delete(book)
                evict()
              } else {
                importQueuedBehind = true
              }
            })
            writing.set(book, current)
            await current
          }
        }
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      const latest = books.get(book)
      const writeRaced = ranImport
        ? (importAborted || importQueuedBehind || writing.get(book) !== undefined)
        : (writing.get(book) !== preFullWriting)
      if (racedFull(latest) || writeRaced || writes() !== fullWritable) {
        return liveFallback(latest)
      }
      const entry = {
        records,
        bySeq: index(records),
        size,
        bytes: Math.max(size, 0),
        ino,
        dev,
        readOnly: !fullWritable,
        torn: buf !== undefined && buf.length > 0 && buf[buf.length - 1] !== 0x0a,
      }
      setBook(book, entry)
      return entry
    })().finally(() => {
      if (opening.get(book) === job) opening.delete(book)
    })
    opening.set(book, job)
    return job
  }

  async function preload(bookNames) {
    if (disposed) return 0
    let names
    if (bookNames === undefined) {
      try {
        const entries = await readdir(dir)
        // Skip 32-char lowercase hex hashed stems during directory discovery so we never
        // create phantom hash-keyed cache entries that duplicate real books (callers with
        // non-plain book ids can still pass them explicitly in `bookNames`).
        names = entries
          .filter(name => name.endsWith('.jsonl'))
          .map(name => name.slice(0, -6))
          .filter(stem => !HASHED_BOOK_STEM.test(stem))
          .slice(0, MAX_BOOKS)
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: ledger directory could not be read: %s', error?.message ?? error)
        return 0
      }
    } else {
      names = [...new Set((Array.isArray(bookNames) ? bookNames : [bookNames]).filter(name => typeof name === 'string' && name !== ''))].slice(0, MAX_BOOKS)
    }
    if (disposed || names.length === 0) return 0
    let loadedCount = 0
    await eachLimited(names, LEDGER_CONCURRENCY, async (book) => {
      if (disposed) return
      const entry = await openAsync(book)
      if (entry.size >= 0 || entry.records.length > 0) loadedCount += 1
    })
    return loadedCount
  }

  // Appends a record: in memory at once, on disk in order.
  function append(book, record) {
    const entry = open(book)
    const canWrite = writes()
    if (entry.pendingImport !== undefined && books.get(book) !== entry && canWrite) {
      setBook(book, entry)
    }
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    // A record whose append wrote its complete line but whose fsync never confirmed keeps
    // its memory and an unconfirmed marker instead of rolling back. Sending that same
    // record object again must not append a second copy — the line is already in the
    // file — so the resend dedupes by the record's identity and only re-confirms what is
    // on disk: a file fsync plus the directory barriers, no second write.
    const resend = entry.unconfirmed?.has(record) === true
    if (!resend) {
      entry.records.push(record)
      noteAdded(book, [record])
      if (Number.isInteger(record.seq)) entry.bySeq.set(record.seq, record)
      if (entry.view !== undefined) note(entry.view, record, entry.records.length - 1)
    }
    if (!canWrite && !useLease) return record
    if (resend) {
      const confirmRun = (writing.get(book) ?? Promise.resolve()).then(async () => {
        assertWriteLease(lease, `ledger:${book}`)
        await mkdirDurable()
        if (entry.unconfirmed?.has(record) === true) {
          await confirmBookFile(book)
          entry.unconfirmed?.delete(record)
        } else {
          // A rewrite, eviction, or an earlier confirmation settled it in the meantime;
          // only the directory barriers can still be owed.
          await ensureDirSync()
        }
      })
      const confirmCurrent = confirmRun.catch((error) => {
        rt.warn('ds-bot: a record of %s was not confirmed: %s', book, error?.message ?? error)
      }).finally(() => {
        if (writing.get(book) === confirmCurrent) {
          writing.delete(book)
          evict()
        }
        if (lastWrite.get(book) === confirmRun) lastWrite.delete(book)
      })
      lastWrite.set(book, confirmRun)
      writing.set(book, confirmCurrent)
      evict(book)
      return record
    }
    let addedBytes = 0
    let touchedDisk = false
    let landed = false
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      assertWriteLease(lease, `ledger:${book}`)
      if (entry.pendingImport !== undefined) {
        await mkdirDurable()
        const outcome = await createExclusiveAsync(pathOf(book), entry.pendingImport, () => assertWriteLease(lease, `ledger:${book}`))
        if (outcome === 'contended') {
          const err = new Error(`ds-bot: ledger ${book} import is still in progress`)
          err.code = 'EBUSY'
          throw err
        }
        if (outcome === 'exists') notePublish()
        const st = await statOfAsync(book)
        if (st !== undefined) {
          const delta = st.size - entry.bytes
          entry.size = st.size
          entry.bytes = st.size
          entry.ino = st.ino
          entry.dev = st.dev
          if (books.get(book) === entry) totalBytes += delta
        }
        entry.pendingImport = undefined
      }
      await mkdirDurable()
      assertWriteLease(lease, `ledger:${book}`)
      // No write may publish while an earlier publication (or the mkdir chain) still owes
      // its directory fsync: pay the outstanding barriers before touching the disk.
      await ensureDirSync()
      // Construct the line inside the serialized queue so if a prior write failed
      // and set `entry.torn = true`, this write prepends `\n` instead of fusing lines.
      const line = `${entry.torn ? '\n' : ''}${JSON.stringify(record)}\n`
      entry.torn = false
      addedBytes = Buffer.byteLength(line)
      // The length the file held before this append, measured on the disk itself when
      // the cache does not know it (a fresh or recovered book): the repair of a partial
      // write cuts back to exactly this, never to a stale cache size.
      let preSize = entry.size
      if (preSize < 0) {
        const st = await statOfAsync(book)
        preSize = st?.size ?? -1
      }
      // appendFile creates the file when it is missing: the book file itself is a new
      // directory entry then, so the directory needs an fsync after the append too.
      const fileMissing = preSize < 0
      entry.size = (fileMissing ? 0 : preSize) + addedBytes
      entry.bytes += addedBytes
      if (books.get(book) === entry) totalBytes += addedBytes
      touchedDisk = true
      // `flush: true` fsyncs the file before the write resolves: without it a power loss
      // can drop records `flush()`/`written()` already confirmed.
      try {
        await appendFile(pathOf(book), line, { encoding: 'utf8', flush: true })
      } catch (writeError) {
        // The append failed, but the file may hold anything from nothing to the complete
        // line. Rolling memory back blindly diverges it from the disk and writes the line
        // a second time when the record is sent again, so inspect what actually landed.
        let actualSize = -1
        try {
          actualSize = (await stat(pathOf(book))).size
        } catch { /* genuinely absent or unreadable */ }
        if (fileMissing && actualSize >= 0) notePublish()
        // The length the file held before this append: for a file this write was about
        // to create that is zero, not the unknown-size marker.
        const preLen = preSize >= 0 ? preSize : 0
        if (actualSize === preLen + addedBytes) {
          const lineBuffer = Buffer.from(line, 'utf8')
          let tailMatches = false
          let fh
          try {
            fh = await openFile(pathOf(book), 'r')
            const tail = Buffer.alloc(addedBytes)
            let offset = 0
            while (offset < addedBytes) {
              const { bytesRead } = await fh.read(tail, offset, addedBytes - offset, preLen + offset)
              if (bytesRead === 0) break
              offset += bytesRead
            }
            tailMatches = offset === addedBytes && tail.equals(lineBuffer)
          } catch { /* unreadable: not the complete line */ } finally {
            await fh?.close().catch(() => {})
          }
          if (tailMatches) {
            // Complete write, unconfirmed flush: the line is fully on disk and only its
            // fsync never reported success. Memory keeps the record (rolling it back
            // would write it twice on the resend) and the record is marked unconfirmed:
            // a resend of the same object re-confirms instead of re-appending.
            if (entry.unconfirmed === undefined) entry.unconfirmed = new Map()
            entry.unconfirmed.set(record, preLen + addedBytes)
            landed = true
            throw writeError
          }
        }
        // Nothing landed, or part of the line did: cut the file back to exactly what it
        // held before this append and flush the repaired tail, so neither half a line nor
        // unaccounted bytes ride the book when the record is written again.
        if (actualSize > preLen && (preSize >= 0 || fileMissing)) {
          try {
            await truncate(pathOf(book), preLen)
            await syncFile(pathOf(book))
          } catch (repairError) {
            rt.warn('ds-bot: ledger %s could not be repaired after a partial write: %s', book, repairError?.message ?? repairError)
          }
        }
        throw writeError
      }
      // The complete line is on disk now. When the directory fsync after it fails, the
      // write still rejects (the new file's entry is not confirmed durable) but memory
      // must keep the record: rolling it back would diverge memory from disk and write
      // the line a second time when it is sent again.
      landed = true
      if (fileMissing) notePublish()
      if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: a record of %s was not written: %s', book, error?.message ?? error)
      // Memory holds only what the disk has, so a record that did not land is written again
      // when it is sent again. Part of its line may have landed: the next one starts anew.
      if (landed) return
      if (books.get(book) !== entry) return
      // Replace the array reference on rollback so incremental readers (`delivery.js`) can
      // detect mutations in O(1) via reference identity.
      entry.records = entry.records.filter(item => item !== record)
      entry.view = undefined
      // An earlier record may hold the same seq; range walks bySeq, so it must find that one.
      if (Number.isInteger(record.seq) && entry.bySeq.get(record.seq) === record) entry.bySeq = index(entry.records)
      if (touchedDisk) {
        entry.torn = true
        entry.size = -1
      }
      const nextBytes = Math.max(0, entry.bytes - addedBytes)
      totalBytes += nextBytes - entry.bytes
      entry.bytes = nextBytes
    }).finally(() => {
      if (writing.get(book) === current) {
        writing.delete(book)
        if (entry.pendingImport !== undefined && books.get(book) === entry) {
          books.delete(book)
          totalBytes -= entry.bytes
        }
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
    evict(book)
    return record
  }

  // Everything appended so far is on disk — and crash-durable: before flush confirms
  // anything, the directory barriers owed by earlier publications are paid. A barrier
  // that cannot be paid fails the confirmation instead of silently confirming entries a
  // power loss can still lose.
  const flush = async (book) => {
    if (book !== undefined) {
      await writing.get(book)
      if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
      return
    }
    await Promise.all(writing.values())
    if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
  }

  // Prepends earlier records before what the book already holds, once, oldest first.
  function prepend(book, records) {
    const entry = open(book)
    const canWrite = writes()
    if (entry.pendingImport !== undefined && books.get(book) !== entry && canWrite) {
      setBook(book, entry)
    }
    const added = []
    const seen = new Set()
    for (const record of records) {
      if (!Number.isInteger(record?.seq) || entry.bySeq.has(record.seq) || seen.has(record.seq)) continue
      seen.add(record.seq)
      added.push(record)
    }
    if (added.length === 0) return 0
    added.sort((a, b) => a.seq - b.seq)
    // Later rewrites must not write these records themselves: they are covered by this
    // prepend's own rewrite (or, when this host only reads, by nobody — consistent with
    // the rest of memory on a host that writes nothing).
    noteAdded(book, added)
    // Concatenated element by element, never spread: `[...a, ...b]` builds a spread
    // argument list and throws RangeError on very large books before anything can react.
    entry.records = added.concat(entry.records)
    entry.view = undefined
    for (const record of added) entry.bySeq.set(record.seq, record)
    const useLease = leaseAware()
    if (rt.readOnly?.() !== undefined || (!canWrite && !useLease)) return added.length
    const lease = useLease ? rt.teamWriteLease() : undefined
    // What this rewrite writes is read from live memory inside the serialized queue,
    // minus the records added after this call: a later append or prepend is written by
    // its own queued write and must not land twice, while an append queued before this
    // rewrite that failed and rolled itself out of memory is not resurrected. Reading
    // live memory (instead of a call-time identity snapshot) is what keeps records a
    // mergeRecords committed in the meantime — with object identities its transform
    // replaced — inside this rewrite.
    const { excluded, untrack } = trackRewrite(book)
    let wasTorn = false
    let deltaBytes = 0
    let touchedDisk = false
    let landed = false
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      try {
        assertWriteLease(lease, `ledger:${book}`)
        if (entry.pendingImport !== undefined) {
          await mkdirDurable()
          const outcome = await createExclusiveAsync(pathOf(book), entry.pendingImport, () => assertWriteLease(lease, `ledger:${book}`))
          if (outcome === 'contended') {
            const err = new Error(`ds-bot: ledger ${book} import is still in progress`)
            err.code = 'EBUSY'
            throw err
          }
          if (outcome === 'exists') notePublish()
          entry.pendingImport = undefined
        }
        wasTorn = entry.torn
        const snapshot = entry.records.filter(record => !excluded.has(record)).map(record => `${JSON.stringify(record)}\n`).join('')
        await mkdirDurable()
        assertWriteLease(lease, `ledger:${book}`)
        // No write may publish while an earlier publication (or the mkdir chain) still
        // owes its directory fsync: pay the outstanding barriers before touching the disk.
        await ensureDirSync()
        const temp = `${pathOf(book)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
        try {
          // Flushed before the rename: after a crash or power loss, a renamed file whose
          // data never reached the disk can come back empty (#2238).
          await writeFileFlushed(temp, snapshot, 'utf8')
          assertWriteLease(lease, `ledger:${book}`)
          await replaceFile(temp, pathOf(book), () => assertWriteLease(lease, `ledger:${book}`), { sync: useLease })
          // The rename replaced the directory entry: without a directory fsync a power
          // loss can still roll the book back to the pre-rename inode, so the publication
          // joins the owed generations before anything else can confirm it.
          notePublish()
          // The rewrite is published now: bookkeeping commits before the directory fsync
          // so a failure of that fsync leaves memory consistent with what is on disk.
          // The write still rejects then (the entry is not confirmed durable) but memory
          // must keep the prepended records: rolling them back would diverge memory from
          // disk, and a retry dedupes them by seq instead of doubling.
          landed = true
          touchedDisk = true
          entry.torn = false
          // The rewritten file replaces everything that was in it: unconfirmed markers
          // from before the rewrite refer to bytes that no longer exist.
          entry.unconfirmed = undefined
          const nextBytes = Buffer.byteLength(snapshot)
          deltaBytes = nextBytes - entry.bytes
          if (books.get(book) === entry) totalBytes += deltaBytes
          entry.size = nextBytes
          entry.bytes = nextBytes
          if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
        } catch (error) {
          await unlink(temp).catch(() => {})
          throw error
        }
      } finally {
        untrack()
      }
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: earlier records of %s were not written: %s', book, error?.message ?? error)
      if (landed) return
      if (books.get(book) !== entry) return
      const dropped = new Set(added)
      entry.records = entry.records.filter(record => !dropped.has(record))
      entry.view = undefined
      // Rebuilt rather than deleted one by one, as in the append rollback: range walks
      // bySeq and must not keep a seq of a record that is no longer there.
      entry.bySeq = index(entry.records)
      if (wasTorn) entry.torn = true
      if (touchedDisk) entry.size = -1
      const rolledBytes = Math.max(0, entry.bytes - deltaBytes)
      totalBytes += rolledBytes - entry.bytes
      entry.bytes = rolledBytes
    }).finally(() => {
      if (writing.get(book) === current) {
        writing.delete(book)
        if (entry.pendingImport !== undefined && books.get(book) === entry) {
          books.delete(book)
          totalBytes -= entry.bytes
        }
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
    evict(book)
    return added.length
  }

  // Durably merges legacy records (e.g. from state.exchanges) ahead of any newer records
  // in `book`, deduplicating by record.id. Returns true only when every incoming record
  // is confirmed on disk (either already present on an existing book file or atomically
  // written); returns false on write failure, read-only transition, or concurrent drop(book).
  async function mergeRecords(book, incoming, transform) {
    if (!writes()) return false
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    const leaseOk = () => {
      try {
        assertWriteLease(lease, `ledger:${book}`)
        return true
      } catch {
        return false
      }
    }
    if (!leaseOk()) return false
    const list = Array.isArray(incoming) ? incoming.filter(record => record !== null && typeof record === 'object') : []
    if (list.length === 0 && transform === undefined) return true
    // Track the drop generation at call time and register this rewrite while it waits in
    // the queue: records `append`/`prepend` add to memory after this call land in the
    // exclusion set, so they are written only by their own queued writes — never twice —
    // and the memory commit below never drops or transforms them.
    const gen = dropGen.get(book) ?? 0
    const { excluded, untrack } = trackRewrite(book)
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      try {
        if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
        let diskText
        try {
          diskText = await readFile(pathOf(book), 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
        const existingOnDisk = diskText !== undefined
        // What this rewrite covers is read inside the serialized queue, where the write
        // steps of everything called before it have already run or rolled back: the live
        // memory of a writable entry is that state exactly. Reading it (instead of a
        // call-time identity snapshot) is what keeps records a prepend added after this
        // call inside the memory commit — and what keeps the records themselves inside
        // the rewrite no matter which object identities earlier transforms replaced.
        // A cold or read-only-stale book is seeded into the cache from the very objects
        // this coverage parses, so an open() racing the write below shares their identity
        // instead of parsing its own copy the memory commit could not match.
        let liveAtRead = books.get(book)
        if ((liveAtRead === undefined || liveAtRead.readOnly) && diskText !== undefined) {
          const seededRecords = parseBook(diskText)
          const seededStat = statOf(book)
          const seeded = {
            records: seededRecords,
            bySeq: index(seededRecords),
            size: seededStat?.size ?? Buffer.byteLength(diskText),
            bytes: seededStat?.size ?? Buffer.byteLength(diskText),
            ino: seededStat?.ino ?? 0,
            dev: seededStat?.dev ?? 0,
            readOnly: false,
            torn: diskText.length > 0 && !diskText.endsWith('\n'),
          }
          setBook(book, seeded)
          liveAtRead = seeded
        }
        // A book with no file and no cache entry yet has no parsed objects to share: a
        // synchronous open() (or the importer behind it) racing the write below seeds the
        // cache with records this snapshot does not hold, and writing this snapshot over
        // the racer's freshly created file would lose them while the positional memory
        // commit doubled them. The guard below refuses that rename (`EREMERGE`) and the
        // coverage is recomputed against the racer's cache entry, so import and merge
        // deduplicate into one sequence instead of clobbering each other. A cache entry
        // replacing the one this coverage read (as a read-only flap re-read parses, with
        // identities no commit walk could match) is refused outright (`ESUPERSEDED`): the
        // merge fails rather than doubling the book or keeping un-transformed records.
        for (let retries = 0; ; retries += 1) {
          const useMemory = liveAtRead !== undefined && !liveAtRead.readOnly
          const current = useMemory ? liveAtRead.records.filter(record => !excluded.has(record)) : []
          const existingIds = new Set()
          for (const record of current) {
            if (record?.event === undefined && typeof record?.id === 'string' && record.id !== '') {
              existingIds.add(record.id)
            }
          }
          const deduped = []
          const seenIncoming = new Map()
          for (const record of list) {
            if (typeof record.id === 'string' && record.id !== '') {
              if (existingIds.has(record.id)) continue
              const prevAt = seenIncoming.get(record.id)
              if (prevAt !== undefined) deduped[prevAt] = record
              else {
                seenIncoming.set(record.id, deduped.length)
                deduped.push(record)
              }
            } else {
              deduped.push(record)
            }
          }
          // A success the rewrite does not publish anything for — every incoming record
          // already on disk, a no-op transform, nothing to write — still reports durable
          // records, so the owed directory barriers must be paid first; and the wait for
          // that payment is a window in which drop() can remove the book underneath the
          // merge, so the drop generation and the lease are re-validated after it before
          // `true` confirms anything.
          const confirmWithoutWriting = () => {
            if (mkdirDebt.size === 0 && !dirSyncOwed()) return true
            return ensureDirSync().then(
              () => leaseOk() && (dropGen.get(book) ?? 0) === gen,
              () => false,
            )
          }
          if (existingOnDisk && deduped.length === 0 && transform === undefined) return await confirmWithoutWriting()
          // Concatenated element by element, never spread: spreading a very large
          // coverage into an argument list throws RangeError before the rewrite even
          // reaches the disk, after which nothing about the book could be prepared.
          const combined = deduped.length > 0 ? deduped.concat(current) : current
          const merged = transform === undefined ? combined : combined.map(transform)
          if (existingOnDisk && deduped.length === 0 && merged.every((record, i) => record === current[i])) return await confirmWithoutWriting()
          if (merged.length === 0) return await confirmWithoutWriting()
          const snapshot = merged.map(record => `${JSON.stringify(record)}\n`).join('')
          await mkdirDurable()
          if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
          // No write may publish while an earlier publication (or the mkdir chain) still
          // owes its directory fsync.
          try {
            await ensureDirSync()
          } catch {
            return false
          }
          if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
          const temp = `${pathOf(book)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
          // Commit memory in place, positionally, atomically with the rename: the merged
          // sequence (incoming legacy records ahead of the transformed coverage) takes the
          // place of the first covered record, and every record added after this call —
          // appended at the tail or prepended at the head, where it sits in memory by now —
          // is preserved exactly where it is. When there is nothing covered, the incoming
          // records are the oldest of the book and go ahead of everything else. The commit
          // rides replaceFile's sync rename so no open() can re-read the new file into the
          // cache in between and make the walk below double the incoming records. The
          // guard keeps the cache entry identical to the one the coverage was read from,
          // so live memory here holds exactly the coverage plus the exclusion set — every
          // excluded record is preserved where it sits, and a record matching neither
          // (which the invariant says cannot exist) is dropped rather than kept next to
          // its transformed replacement.
          // Everything that can throw — the transform, the serialization, and the
          // merged array construction — is already behind us at this point: the
          // publication callback only commits state prepared before the rename. The
          // arrays are concatenated element by element, never spread: `push(...merged)`
          // and `unshift(...merged)` build a spread argument list and throw RangeError
          // on a large book (180k records), which inside the zero-yield rename window
          // would tear the publication away from its memory commit.
          const nextBytes = Buffer.byteLength(snapshot)
          const commitMemory = () => {
            const live = books.get(book)
            if (live !== undefined && !live.readOnly) {
              const next = []
              let coveredAt = 0
              let inserted = false
              for (const record of live.records) {
                if (excluded.has(record)) {
                  next.push(record)
                  continue
                }
                if (coveredAt >= current.length || record !== current[coveredAt]) continue
                if (!inserted) {
                  inserted = true
                  for (const record of merged) next.push(record)
                }
                coveredAt += 1
              }
              if (!inserted) {
                const rest = merged.slice()
                for (const record of next) rest.push(record)
                next.length = 0
                for (const record of rest) next.push(record)
              }
              totalBytes += nextBytes - live.bytes
              live.records = next
              live.bySeq = index(next)
              live.view = undefined
              live.size = nextBytes
              live.bytes = nextBytes
              live.torn = false
              // The rewritten file replaces everything that was in it: unconfirmed
              // markers from before the rewrite refer to bytes that no longer exist.
              live.unconfirmed = undefined
              touch(book, live)
              evict(book)
            } else {
              setBook(book, {
                records: merged,
                bySeq: index(merged),
                size: nextBytes,
                bytes: nextBytes,
                ino: 0,
                dev: 0,
                readOnly: false,
                torn: false,
              })
            }
          }
          const guard = () => {
            const superseded = () => {
              const error = new Error('ds-bot: ledger merge superseded')
              error.code = 'ESUPERSEDED'
              throw error
            }
            if ((dropGen.get(book) ?? 0) !== gen) superseded()
            assertWriteLease(lease, `ledger:${book}`)
            const liveNow = books.get(book)
            if (liveAtRead !== undefined && liveNow !== liveAtRead) superseded()
            if (liveAtRead === undefined && liveNow !== undefined) {
              const error = new Error('ds-bot: ledger merge must re-read its coverage')
              error.code = 'EREMERGE'
              throw error
            }
          }
          try {
            // Flushed before the rename: after a crash or power loss, a renamed file whose
            // data never reached the disk can come back empty (#2238).
            await writeFileFlushed(temp, snapshot, 'utf8')
            if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) {
              await unlink(temp).catch(() => {})
              return false
            }
            await replaceFile(temp, pathOf(book), guard, { sync: true, onReplaced: commitMemory })
            // The rename replaced the directory entry, as in prepend's rewrite: a power
            // loss without a directory fsync can roll the book back to the old inode, so
            // the publication joins the owed generations and `true` (every record
            // confirmed on disk) must wait for the barrier. The wait itself is a window
            // in which drop() can remove the book, so the drop generation and the lease
            // are re-validated after it before `true` confirms anything.
            notePublish()
            if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
            if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
          } catch (error) {
            if (error?.code === 'EREMERGE' && retries < 2) {
              await unlink(temp).catch(() => {})
              // Recompute against the cache entry the racer seeded; one it cannot be
              // merged into (stale read-only, import still pending) supersedes instead.
              const liveNow = books.get(book)
              if (liveNow === undefined || liveNow.readOnly || liveNow.pendingImport !== undefined) return false
              liveAtRead = liveNow
              continue
            }
            await unlink(temp).catch(() => {})
            if (error?.code === 'ESUPERSEDED' || error?.code === 'EREMERGE' || error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only') return false
            throw error
          }
          return true
        }
      } finally {
        untrack()
      }
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: legacy records of %s were not migrated: %s', book, error?.message ?? error)
    }).finally(() => {
      if (writing.get(book) === current) {
        writing.delete(book)
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
    try {
      return await run
    } catch {
      return false
    }
  }

  function drop(book) {
    dropGen.set(book, (dropGen.get(book) ?? 0) + 1)
    const prev = books.get(book)
    if (prev !== undefined) {
      books.delete(book)
      totalBytes -= prev.bytes
    }
    lastWrite.delete(book)
    if (!writes()) return
    dropInFlight.add(book)
    const lease = leaseAware() ? rt.teamWriteLease() : undefined
    const run = (writing.get(book) ?? Promise.resolve()).then(() => {
      assertWriteLease(lease, `ledger:${book}`)
      return rm(pathOf(book), { force: true })
    })
    const current = run.catch(() => {}).finally(() => {
      dropInFlight.delete(book)
      if (writing.get(book) === current) {
        writing.delete(book)
        evict()
      }
    })
    writing.set(book, current)
  }

  const ledger = {
    open,
    openAsync,
    preload,
    hasBook: book => books.has(book) || statOf(book) !== undefined,
    append,
    prepend,
    mergeRecords,
    flush,
    // Rejects when the last record of the book did not reach the disk — or when the
    // directory barriers its publication still owes cannot be confirmed.
    written: (book) => {
      const tail = lastWrite.get(book)
      if (tail === undefined) {
        if (mkdirDebt.size === 0 && !dirSyncOwed()) return Promise.resolve()
        return ensureDirSync()
      }
      return tail.then(() => {
        if (mkdirDebt.size > 0 || dirSyncOwed()) return ensureDirSync()
      })
    },
    drop,
    records: book => open(book).records,
    record: (book, seq) => open(book).bySeq.get(seq),
    after: (book, since) => (since === undefined ? [...open(book).records] : ledger.range(book, Math.floor(since) + 1)),
    range: (book, from, to) => {
      const entry = open(book)
      const view = viewOf(entry)
      const start = Math.max(Math.ceil(from), view.first)
      const end = to === undefined ? view.last : Math.min(to, view.last)
      // Walking the seqs finds the same records in the same order only while each seq is
      // there once and in order; a sparse book is quicker to scan.
      if (!view.ascending || end - start > entry.records.length) {
        return entry.records.filter(record => Number.isInteger(record.seq) && record.seq >= from && (to === undefined || record.seq <= to))
      }
      const rows = []
      for (let seq = start; seq <= end; seq += 1) {
        const record = entry.bySeq.get(seq)
        if (record !== undefined) rows.push(record)
      }
      return rows
    },
    // Where the anchor record with this id is in records(book), or -1.
    anchorAt: (book, id) => viewOf(open(book)).anchors.get(id)?.at ?? -1,
    // The `from` seq of the next anchor after `anchor` (or after `from` when unanchored), or undefined.
    nextAnchor: (book, from, anchor) => {
      const view = viewOf(open(book))
      if (anchor !== undefined) {
        const hit = view.anchors.get(anchor)
        if (hit !== undefined) {
          const next = view.anchorEntries[hit.index + 1]
          return next?.from
        }
      }
      let min
      for (const entry of view.anchorEntries) {
        if (entry.from > from && (min === undefined || entry.from < min)) min = entry.from
      }
      return min
    },
    firstSeq: (book) => {
      const first = viewOf(open(book)).first
      return first === Infinity ? undefined : first
    },
    lastSeq: (book) => {
      const last = viewOf(open(book)).last
      return last > 0 ? last : 0
    },
    // Newest first: every word has to be in the record's text. Accepts either a `pick`
    // function or `{ pick, filter, limit }`; checks `filter` before lowercasing and stops
    // as soon as `limit` hits are collected from the tail.
    search: (book, query, pickOrOptions) => {
      const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      if (words.length === 0) return []
      const pick = typeof pickOrOptions === 'function' ? pickOrOptions : (pickOrOptions?.pick ?? (record => record.text))
      const filter = typeof pickOrOptions === 'object' && typeof pickOrOptions?.filter === 'function' ? pickOrOptions.filter : undefined
      const limit = typeof pickOrOptions === 'object' && Number.isInteger(pickOrOptions?.limit) && pickOrOptions.limit > 0 ? pickOrOptions.limit : SEARCH_MAX
      const records = open(book).records
      const lower = searchTextFor(records)
      const hits = []
      for (let at = records.length - 1; at >= 0; at -= 1) {
        const record = records[at]
        if (filter !== undefined && !filter(record)) continue
        const text = pick(record)
        if (typeof text !== 'string' || text === '') continue
        const value = lower(at, text)
        if (words.every(word => value.includes(word))) {
          hits.push(record)
          if (hits.length === limit) break
        }
      }
      return hits
    },
    // How a kind of book is started from what was kept before the ledger: `prefix`
    // is the start of its name, up to and with the first "-".
    importer: (prefix, read) => { importers.set(prefix, read) },
    // Exposed for diagnostics/tests.
    cachedBooks: () => books.size,
    cachedBytes: () => totalBytes,
  }
  rt.ledger = ledger
  // What is still on its way to disk lands before the plugin goes.
  rt.ctx?.effect?.(() => () => {
    disposed = true
    return Promise.allSettled([flush(), ...opening.values()]).finally(() => {
      books.clear()
      opening.clear()
      totalBytes = 0
    })
  }, 'ds-bot: ledger')
}
