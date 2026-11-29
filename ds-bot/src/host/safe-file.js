// Opens a workspace file through the exact directory chain that authorized it,
// then reads only from the already-open descriptor.
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { within } from './folders.js'

const makeError = (reason, message) => Object.assign(new Error(message), { safeFileReason: reason })
const outside = () => makeError('outside', 'File outside workspace')
const notFound = () => makeError('not-found', 'File not found')
const changed = () => makeError('changed', 'File changed while reading')

// Map a user-written path into the canonical authorized root without resolving
// symlinks inside that root. Absolute access through a configured root alias is
// rewritten to the canonical root; every segment below it remains visible to lstat.
export const rootedPath = (input, root, realRoot = root) => {
  const canonicalRoot = resolve(realRoot)
  const text = String(input ?? '')
  if (!isAbsolute(text)) return resolve(canonicalRoot, text)
  const absolute = resolve(text)
  if (within(absolute, canonicalRoot)) return absolute
  const configuredRoot = resolve(root)
  if (configuredRoot !== canonicalRoot && within(absolute, configuredRoot)) {
    return resolve(canonicalRoot, relative(configuredRoot, absolute))
  }
  return undefined
}

// The spelling of an authorized root can itself cross symlinks above the root
// (`/var` on macOS, or a configured workspace alias). Find the shallowest
// ancestor spelling that really is the root, then preserve every suffix segment
// below it verbatim so symlinked directories inside the root still fail lstat.
export const rootedAccessPath = async (input, root, realRoot = root) => {
  const canonicalRoot = resolve(realRoot)
  const direct = rootedPath(input, root, canonicalRoot)
  if (direct !== undefined || !isAbsolute(String(input ?? ''))) return direct
  const absolute = resolve(input)
  const matches = []
  for (let at = absolute; ;) {
    at = resolve(at, '..')
    if (await realpath(at).catch(() => undefined) === canonicalRoot) matches.push(at)
    if (resolve(at, '..') === at) break
  }
  const rootSpelling = matches.at(-1)
  return rootSpelling === undefined ? undefined : resolve(canonicalRoot, relative(rootSpelling, absolute))
}

// An extra folder is a root only when the configured path itself is the real
// directory: no symlink leaf and no symlink-containing spelling of it.
export const approvedRealDirectory = async (dir) => {
  const resolved = resolve(dir)
  const info = await lstat(resolved).catch(() => undefined)
  if (info?.isDirectory() !== true || info.isSymbolicLink()) return undefined
  const realDir = await realpath(resolved).catch(() => undefined)
  return realDir === resolved ? resolved : undefined
}

const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino

const chainFor = async (root, target) => {
  const rootPath = resolve(root)
  const targetPath = resolve(target)
  if (!within(targetPath, rootPath) || targetPath === rootPath) throw outside()
  const rootInfo = await lstat(rootPath).catch(() => undefined)
  if (rootInfo?.isDirectory() !== true || rootInfo.isSymbolicLink()) throw outside()
  const rel = relative(rootPath, targetPath)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw outside()
  const segments = rel.split(sep).filter(Boolean)
  if (segments.some(segment => segment === '.' || segment === '..')) throw outside()
  const chain = [{ path: rootPath, stat: rootInfo }]
  let at = rootPath
  for (let index = 0; index < segments.length; index += 1) {
    at = join(at, segments[index])
    const info = await lstat(at).catch(() => undefined)
    if (info === undefined) throw notFound()
    const leaf = index === segments.length - 1
    if (!leaf && (info.isSymbolicLink() || !info.isDirectory())) throw outside()
    chain.push({ path: at, stat: info })
  }
  return chain
}

const verifyRealChain = async (chain) => {
  for (const entry of chain) {
    if (await realpath(entry.path).catch(() => undefined) !== entry.path) throw outside()
  }
}

const verifyOpenedChain = async (root, target, handle, before) => {
  const info = await handle.stat()
  const leaf = before.at(-1)
  if (!info.isFile() || !leaf.stat.isFile() || leaf.stat.isSymbolicLink()) throw notFound()
  if (!sameInode(info, leaf.stat)) throw outside()
  let after
  try {
    after = await chainFor(root, target)
  } catch {
    throw outside()
  }
  if (after.length !== before.length) throw outside()
  for (let index = 0; index < before.length; index += 1) {
    if (after[index].path !== before[index].path || !sameInode(after[index].stat, before[index].stat)) throw outside()
  }
  await verifyRealChain(after)
  return info
}

export const openFileWithinRoot = async (root, target) => {
  const before = await chainFor(root, target)
  let handle
  try {
    handle = await open(resolve(target), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    throw notFound()
  }
  try {
    const stat = await verifyOpenedChain(root, target, handle, before)
    return { handle, stat }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

export const readFileWithinRoot = async (root, target, maxBytes) => {
  const { handle, stat: info } = await openFileWithinRoot(root, target)
  try {
    if (info.size > maxBytes) throw makeError('too-large', `File over the ${maxBytes}-byte limit`)
    const capacity = Math.min(info.size + 1, maxBytes + 1)
    const buffer = Buffer.alloc(capacity)
    let size = 0
    while (size < capacity) {
      const { bytesRead } = await handle.read(buffer, size, capacity - size, null)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size > maxBytes) throw makeError('too-large', `File over the ${maxBytes}-byte limit`)
    if (size === capacity && info.size < maxBytes) throw changed()
    return buffer.subarray(0, size)
  } finally {
    await handle.close()
  }
}
