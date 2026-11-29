// Resolves a local file a Bot linked in Markdown through the same workspace,
// approved-folder, private-Bot and data-root fences used for outbound images.
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expandHome, within } from '../folders.js'

const FILE_MAX = 5 * 1024 * 1024
const MIME_BY_EXT = new Map([
  ['.pdf', 'application/pdf'], ['.csv', 'text/csv'], ['.zip', 'application/zip'],
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.html', 'text/html'], ['.htm', 'text/html'],
  ['.json', 'application/json'], ['.xml', 'application/xml'], ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'], ['.mp4', 'video/mp4'],
])

const cleanLocalPath = (raw) => {
  const noHash = String(raw ?? '').trim().split('#')[0].split('?')[0]
  if (noHash === '') throw new Error('No file named')
  let decoded = noHash
  try { decoded = decodeURIComponent(noHash) } catch { /* keep malformed escapes verbatim */ }
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) && !/^[a-z]:[\\/]/i.test(decoded) && !/^file:\/\//i.test(decoded)) {
    throw new Error('Unsupported file scheme')
  }
  if (/^file:\/\//i.test(noHash)) {
    try { return expandHome(fileURLToPath(noHash)) } catch { throw new Error('Invalid file URL') }
  }
  return expandHome(decoded)
}

const realOf = async (rt, path) => (rt.realBeyond?.(path) ?? rt.real(path))

export async function resolveOutboundFile(rt, { sessionId, path, trustedAuthorId, maxBytes = FILE_MAX }) {
  const cleanPath = cleanLocalPath(path)
  const groupOwner = rt.groupOwners?.get(sessionId)
  const pastOwner = rt.pastOwners?.get(sessionId)
  const room = rt.roomOf?.(sessionId) ?? rt.roomOf?.(groupOwner?.roomId ?? pastOwner?.roomId)
  const botId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
    ?? (room === undefined ? rt.chatOwners?.get(sessionId) ?? pastOwner?.botId ?? rt.botOf?.(sessionId)?.id : undefined)
  if (botId === undefined && room === undefined && rt.agentOf?.(sessionId) === undefined) throw new Error('Unknown session')
  const authorId = typeof trustedAuthorId === 'string' && rt.botOf?.(trustedAuthorId) !== undefined ? trustedAuthorId : undefined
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
      const containsFile = dir => within(realPath, resolve(dir))
      const extraRoomId = roomId ?? groupOwner?.roomId ?? pastOwner?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId
      allowed = rt.extraDirsOf?.({ botId: extraRoomId === undefined ? botId : undefined, roomId: extraRoomId })?.some(containsFile) === true
      const extraAuthorId = authorId ?? botId
      if (!allowed && extraRoomId !== undefined && typeof extraAuthorId === 'string') {
        allowed = rt.extraDirsOf?.({ botId: extraAuthorId, roomId: extraRoomId })?.some(containsFile) === true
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
  const sensitive = [rt.home, resolve(home, '.dsh'), resolve(home, '.ds-bot')].filter(Boolean)
  if (!allowed || privateOwner !== undefined || sensitive.some(dir => within(realPath, resolve(dir))) || await rt.inData?.(realPath)) {
    throw new Error('File outside workspace')
  }
  const info = await stat(realPath).catch(() => undefined)
  if (info?.isFile() !== true) throw new Error('File not found')
  if (info.size > maxBytes) throw new Error(`File over the IM platform's ${maxBytes}-byte limit`)
  const bytes = await readFile(realPath)
  return {
    name: basename(realPath),
    mime: MIME_BY_EXT.get(extname(realPath).toLowerCase()) ?? 'application/octet-stream',
    bytes: bytes.toString('base64'),
    size: bytes.length,
  }
}
