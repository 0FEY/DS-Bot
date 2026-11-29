// Resolves a local file a Bot linked in Markdown through the same workspace,
// approved-folder, private-Bot and data-root fences used for outbound images.
import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expandHome, within } from '../folders.js'
import { FILE_EXTENSIONS, hasUncPrefix } from './outbound-images.js'

const FILE_MAX = 5 * 1024 * 1024
const MIME_BY_EXT = new Map([
  ['.pdf', 'application/pdf'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.csv', 'text/csv'],
  ['.zip', 'application/zip'],
  ['.rar', 'application/vnd.rar'],
  ['.7z', 'application/x-7z-compressed'],
  ['.tar', 'application/x-tar'],
  ['.gz', 'application/gzip'],
  ['.tgz', 'application/gzip'],
  ['.epub', 'application/epub+zip'],
  ['.tex', 'application/x-tex'],
  ['.rtf', 'application/rtf'],
  ['.odt', 'application/vnd.oasis.opendocument.text'],
  ['.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['.odp', 'application/vnd.oasis.opendocument.presentation'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
])

const cleanLocalPath = (raw) => {
  const noHash = String(raw ?? '').trim().split('#')[0].split('?')[0]
  if (noHash === '') throw new Error('No file named')
  if (hasUncPrefix(noHash)) throw new Error('Unsupported file scheme')
  let decoded = noHash
  try { decoded = decodeURIComponent(noHash) } catch { /* keep malformed escapes verbatim */ }
  if (hasUncPrefix(decoded)) throw new Error('Unsupported file scheme')
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) && !/^[a-z]:[\\/]/i.test(decoded) && !/^file:\/\//i.test(decoded)) {
    throw new Error('Unsupported file scheme')
  }
  if (/^file:\/\//i.test(noHash)) {
    try {
      const url = new URL(noHash)
      if (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost') throw new Error('Unsupported file scheme')
      const converted = fileURLToPath(url)
      if (hasUncPrefix(converted)) throw new Error('Unsupported file scheme')
      return expandHome(converted)
    } catch (error) {
      if (error?.message === 'Unsupported file scheme') throw error
      throw new Error('Invalid file URL')
    }
  }
  return expandHome(decoded)
}

const realOf = async (rt, path) => (rt.realBeyond?.(path) ?? rt.real(path))

const approvedExtraDir = async (dir) => {
  const resolved = resolve(dir)
  const info = await lstat(resolved).catch(() => undefined)
  if (info === undefined || info.isSymbolicLink()) return undefined
  const realDir = await realpath(resolved).catch(() => undefined)
  return realDir === resolved ? resolved : undefined
}

const readBoundedFile = async (realPath, maxBytes) => {
  const overLimit = () => new Error(`File over the IM platform's ${maxBytes}-byte limit`)
  let beforeStat
  try {
    beforeStat = await lstat(realPath)
  } catch {
    throw new Error('File not found')
  }
  if (!beforeStat.isFile() || beforeStat.isSymbolicLink()) throw new Error('File not found')
  let handle
  try {
    handle = await open(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    throw new Error('File not found')
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('File not found')
    if (info.size > maxBytes) throw overLimit()
    if (info.dev !== beforeStat.dev || info.ino !== beforeStat.ino) throw new Error('File outside workspace')
    if (await realpath(realPath).catch(() => undefined) !== realPath) throw new Error('File outside workspace')
    const capacity = Math.min(info.size + 1, maxBytes + 1)
    const buffer = Buffer.alloc(capacity)
    let size = 0
    while (size < capacity) {
      const { bytesRead } = await handle.read(buffer, size, capacity - size, null)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size > maxBytes) throw overLimit()
    if (size === capacity && info.size < maxBytes) throw new Error('File changed while reading')
    return buffer.subarray(0, size)
  } finally {
    await handle.close()
  }
}

export async function resolveOutboundFile(rt, { sessionId, path, trustedAuthorId, maxBytes = FILE_MAX }) {
  const cleanPath = cleanLocalPath(path)
  const groupOwner = rt.groupOwners?.get(sessionId)
  const pastOwner = rt.pastOwners?.get(sessionId)
  const room = rt.roomOf?.(sessionId) ?? rt.roomOf?.(groupOwner?.roomId ?? pastOwner?.roomId)
  const botId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
    ?? (room === undefined ? rt.chatOwners?.get(sessionId) ?? pastOwner?.botId ?? rt.botOf?.(sessionId)?.id : undefined)
  if (botId === undefined && room === undefined && rt.agentOf?.(sessionId) === undefined) throw new Error('Unknown session')
  const authorId = room !== undefined && typeof trustedAuthorId === 'string' && rt.botOf?.(trustedAuthorId) !== undefined
    && (room.members?.includes(trustedAuthorId) || rt.botOf?.(trustedAuthorId)?.private !== true)
    ? trustedAuthorId
    : undefined
  const targetSessionId = room !== undefined
    ? (sessionId === room.id && rt.sessionOfRoom?.(room) !== sessionId && !(room.parts ?? []).some(part => part.sessionId === sessionId)
      ? rt.sessionOfRoom?.(room) ?? sessionId
      : sessionId)
    : (sessionId === botId && pastOwner === undefined && !rt.chatOwners?.has(sessionId)
      ? rt.chatOf?.(botId) ?? sessionId
      : sessionId)
  const agent = await rt.resolveAgent?.(targetSessionId).catch(() => undefined)
  const baseDir = rt.sessionFolder?.(agent?.session) ?? rt.workDirOf?.({ botId, roomId: room?.id }) ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
  if (!baseDir) throw new Error('Workspace unavailable')
  const realBase = await realOf(rt, baseDir)
  let realPath = await realOf(rt, resolve(realBase, cleanPath))
  let allowed = within(realPath, realBase)

  if (!isAbsolute(cleanPath) && authorId !== undefined) {
    const authorDir = rt.workDirOf?.({ botId: authorId, roomId: room?.id })
    if (authorDir) {
      const realAuthorBase = await realOf(rt, authorDir)
      if (realAuthorBase !== realBase) {
        const authorPath = await realOf(rt, resolve(realAuthorBase, cleanPath))
        if (within(authorPath, realAuthorBase) && await stat(authorPath).then(info => info.isFile(), () => false)) {
          realPath = authorPath
          allowed = true
        }
      }
    }
  }

  if (!allowed && isAbsolute(cleanPath)) {
    const roomId = room?.id
    const workDirs = [
      rt.teamFolder?.(), rt.defaultTeamFolder?.(), rt.workDirOf?.({ botId, roomId }),
      ...(authorId === undefined ? [] : [rt.workDirOf?.({ botId: authorId, roomId }), rt.workDirOf?.({ botId: authorId })]),
    ].filter(Boolean)
    for (const dir of new Set(workDirs)) {
      if (within(realPath, await rt.real(dir))) { allowed = true; break }
    }
    if (!allowed) {
      const containsFile = async (dirs) => {
        for (const dir of dirs ?? []) {
          const approved = await approvedExtraDir(dir)
          if (approved !== undefined && within(realPath, approved)) return true
        }
        return false
      }
      const extraRoomId = roomId ?? groupOwner?.roomId ?? pastOwner?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId
      allowed = await containsFile(rt.extraDirsOf?.({ botId: extraRoomId === undefined ? botId : undefined, roomId: extraRoomId }))
      const extraAuthorId = authorId ?? botId
      if (!allowed && extraRoomId !== undefined && typeof extraAuthorId === 'string') {
        allowed = await containsFile(rt.extraDirsOf?.({ botId: extraAuthorId, roomId: extraRoomId }))
      }
    }
    if (!allowed && rt.engineOfBot?.(rt.botOf?.(authorId ?? botId)) === 'local-antigravity') {
      const userHome = await rt.real(homedir())
      allowed = ['antigravity-cli', 'antigravity'].some(dir => within(realPath, resolve(userHome, '.gemini', dir, 'brain')))
    }
    if (!allowed) {
      const partIds = new Set([
        ...(rt.partsOf?.(botId, room?.id) ?? []).map(part => part.sessionId),
        ...(authorId === undefined ? [] : [
          ...(rt.partsOf?.(authorId, room?.id) ?? []).map(part => part.sessionId),
          ...(rt.partsOf?.(authorId) ?? []).map(part => part.sessionId),
        ]),
      ])
      for (const partSessionId of partIds) {
        const partAgent = await rt.resolveAgent?.(partSessionId).catch(() => undefined)
        const partDir = rt.sessionFolder?.(partAgent?.session)
        if (partDir && within(realPath, await rt.real(partDir))) { allowed = true; break }
      }
    }
  }

  const privateOwner = typeof rt.privateOwnerOf === 'function'
    ? await rt.privateOwnerOf(realPath, { self: authorId ?? botId, base: realBase })
    : undefined
  const home = await rt.real(homedir()).catch(() => resolve(homedir()))
  const team = rt.teamFolder?.()
  const realTeam = team === undefined ? undefined : await realOf(rt, team)
  const hitsSensitive = async (dir) => {
    const realDir = await realOf(rt, dir)
    const workspaceException = realTeam !== undefined && within(realPath, realTeam) && realTeam !== realDir && within(realTeam, realDir)
    return [resolve(dir), realDir].some(candidate => within(realPath, candidate) && !workspaceException)
  }
  let sensitive = false
  for (const dir of [resolve(home, '.dsh'), resolve(home, '.ds-bot')]) {
    if (await hitsSensitive(dir)) { sensitive = true; break }
  }
  if (!allowed || privateOwner !== undefined || sensitive || await rt.inData?.(realPath)) {
    throw new Error('File outside workspace')
  }
  if (!FILE_EXTENSIONS.has(extname(realPath).toLowerCase())) throw new Error('Unsupported file format')
  const bytes = await readBoundedFile(realPath, maxBytes)
  return {
    name: basename(realPath).replaceAll('\r', '').replaceAll('\n', '').replaceAll('\0', '').replaceAll('/', '').replaceAll('\\', '') || 'file',
    mime: MIME_BY_EXT.get(extname(realPath).toLowerCase()) ?? 'application/octet-stream',
    bytes,
    size: bytes.length,
  }
}
