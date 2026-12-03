// Tray menu Bot summary & Retina icon rasterizer for the desktop shell.
// Kept free of Settings / heavy UI imports so cold start stays lean.
import { activityTime } from '../shared/conversation-order.js'
import { characterStandaloneSvg, lookOf, shapeId } from './characters.js'
import { t } from './i18n.js'
import { waitsOf } from './inbox-summary.js'
import { lruGet, lruSet } from './lru.js'
import { currentPart } from './text.js'

const STATE_PRIORITY = { waiting: 3, working: 2, unread: 1, idle: 0 }
const ICON_CACHE_MAX = 64
const ICON_PNG_MAX = 16384
const iconCache = new Map()
const iconInflight = new Map()

function isMainBot(roster, id) {
  if (!roster || !id) return false
  if (roster.mainBotId === id) return true
  return Array.isArray(roster.mainBotIds) && roster.mainBotIds.includes(id)
}

/**
 * Pick the most relevant Bots for the system tray menu: waiting/working/unread
 * first, then most recently active.
 */
export function selectTrayBots({
  roster,
  statuses,
  completions,
  work,
  updatedAtBySession,
  max = 6,
  maxActive = 8,
} = {}) {
  const bots = Array.isArray(roster?.bots) ? roster.bots : []
  if (bots.length === 0) return []

  const groupWorking = new Set()
  const rooms = work?.rooms
  if (rooms && typeof rooms === 'object') {
    for (const entries of Object.values(rooms)) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (typeof entry?.botId === 'string' && entry.botId !== '') groupWorking.add(entry.botId)
      }
    }
  }

  const ranked = []
  for (let index = 0; index < bots.length; index += 1) {
    const bot = bots[index]
    if (!bot || typeof bot.id !== 'string' || !bot.id) continue
    const main = isMainBot(roster, bot.id)
    if (bot.hidden === true && !main) continue
    const part = currentPart(bot)
    const status = statuses?.get?.(part)
    const waits = waitsOf(roster, { botId: bot.id })
    const pending = waits.any || status?.pendingInteraction !== undefined
    const working = status?.running === true || groupWorking.has(bot.id)
    const unread = completions?.[part] === true || status?.completionUnread === true
    const state = pending ? 'waiting' : working ? 'working' : unread ? 'unread' : 'idle'
    const lastAt = Math.max(
      activityTime(updatedAtBySession?.[part]),
      activityTime(roster?.botTails?.[bot.id]?.lastAt),
    )
    ranked.push({
      id: bot.id,
      name: String(bot.name ?? '').trim() || bot.id,
      role: typeof bot.role === 'string' ? bot.role.trim() : '',
      state,
      lastAt,
      main,
      index,
      look: lookOf(bot),
    })
  }

  ranked.sort((a, b) => (
    (STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state])
    || (b.lastAt - a.lastAt)
    || (Number(b.main) - Number(a.main))
    || (a.index - b.index)
  ))

  let activeCount = 0
  for (const item of ranked) {
    if (item.state !== 'idle') activeCount += 1
  }
  const limit = Math.min(maxActive, Math.max(max, activeCount))
  return ranked.slice(0, limit).map(({ id, name, role, state, look }) => ({
    id, name, role, state, look,
  }))
}

/** Standalone 100x100 SVG for a built-in Bot character with concrete hex fills (no CSS vars). */
export const botAvatarSvg = (shape, color, options) => characterStandaloneSvg(shape, color, options)

export function trayIconKey(look, { dark = false } = {}) {
  if (typeof look?.image === 'string' && look.image !== '') return `img:${look.image}`
  return `char:${shapeId(look?.shape)}|${String(look?.color ?? '')}|${dark ? 1 : 0}`
}

export function cachedTrayBotIcon(look, options) {
  return lruGet(iconCache, trayIconKey(look, options))
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('image load failed'))
    img.src = src
  })
}

function rasterizeToPng(img, { circular = false, side = 32, inset = 2 } = {}) {
  const canvas = document.createElement('canvas')
  canvas.width = side
  canvas.height = side
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  if (circular) {
    const r = side / 2 - inset
    ctx.save()
    ctx.beginPath()
    ctx.arc(side / 2, side / 2, r, 0, Math.PI * 2)
    ctx.closePath()
    ctx.clip()
    const w = img.naturalWidth || img.width || side
    const h = img.naturalHeight || img.height || side
    const crop = Math.min(w, h)
    const draw = side - inset * 2
    ctx.drawImage(img, (w - crop) / 2, (h - crop) / 2, crop, crop, inset, inset, draw, draw)
    ctx.restore()
  } else {
    const draw = side - inset * 2
    ctx.drawImage(img, inset, inset, draw, draw)
  }
  return canvas.toDataURL('image/png')
}

/** Rasterize a Bot's look into a 32x32 Retina PNG data URL, cached across updates. */
export async function ensureTrayBotIcon(look, { dark = false } = {}) {
  const key = trayIconKey(look, { dark })
  const hit = lruGet(iconCache, key)
  if (hit !== undefined) return hit
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined
  const pending = iconInflight.get(key)
  if (pending) return pending

  const isPhoto = typeof look?.image === 'string' && look.image !== ''
  const src = isPhoto
    ? look.image
    : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botAvatarSvg(look?.shape, look?.color, { dark }))}`

  const promise = loadImage(src).then((img) => {
    let png = rasterizeToPng(img, { circular: isPhoto, side: 32, inset: isPhoto ? 1.5 : 2 })
    if (typeof png === 'string' && png.length > ICON_PNG_MAX) {
      png = rasterizeToPng(img, { circular: isPhoto, side: 24, inset: 1 })
    }
    if (typeof png === 'string' && png.startsWith('data:image/png;base64,') && png.length <= ICON_PNG_MAX) {
      lruSet(iconCache, key, png, ICON_CACHE_MAX)
      return png
    }
    return undefined
  }).catch(() => undefined).finally(() => {
    iconInflight.delete(key)
  })

  iconInflight.set(key, promise)
  return promise
}

/** Localized tray menu labels from the active UI language. */
export function trayLabels() {
  return {
    recentBots: t('Recent Bots'),
    working: t('Working'),
    waiting: t('Waiting for you'),
    open: t('Open DS Bot'),
    settings: t('Settings…'),
    quit: t('Quit DS Bot'),
    stopAll: t('Stop all'),
  }
}
