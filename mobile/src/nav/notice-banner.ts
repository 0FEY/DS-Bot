// Pure model of the in-app notice banner: which chat a notice opens, the copy it
// shows, and which avatar sits on its right. React-Native-free so it runs under Node.

import type { Bot, Room } from '../connection.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { formatNoticeNotification, type NoticeEntry } from '../team/notifications.ts'

export interface NoticeCopy { title: string; body: string }

export interface BannerNotice {
  entry: NoticeEntry
  copy: NoticeCopy
  target: ChatTarget
  seq: number
}

export type NoticeSender =
  | { kind: 'bot'; bot: Bot }
  | { kind: 'room'; room: Room }
  | { kind: 'none' }

export function noticeTarget(entry: NoticeEntry): ChatTarget | null {
  const target: ChatTarget = entry.roomId !== undefined && entry.roomId !== null && entry.roomId !== ''
    ? { kind: 'room', id: entry.roomId }
    : { kind: 'bot', id: entry.botId ?? '' }
  return target.id ? target : null
}

// The banner keeps the preview text; the system notification applies the privacy
// preference itself (notification-bridge).
export function noticeCopy(entry: NoticeEntry): NoticeCopy {
  const { title, body } = formatNoticeNotification(entry, { preview: true })
  return { title, body }
}

export function bannerNotice(entry: NoticeEntry, seq: number): BannerNotice | null {
  const target = noticeTarget(entry)
  return target === null ? null : { entry, copy: noticeCopy(entry), target, seq }
}

// The sender is whoever raised the notice, also in a group; a sender the team no
// longer has falls back to the group's own avatar, and then to an empty seat.
export function noticeSender(notice: BannerNotice, bots: Bot[], rooms: Room[]): NoticeSender {
  const bot = bots.find(candidate => candidate.id === notice.entry.botId)
  if (bot !== undefined) return { kind: 'bot', bot }
  if (notice.target.kind === 'room') {
    const room = rooms.find(candidate => candidate.id === notice.target.id)
    if (room !== undefined) return { kind: 'room', room }
  }
  return { kind: 'none' }
}

export function noticeAccessibilityLabel(copy: NoticeCopy): string {
  return [copy.title, copy.body].map(part => part.trim()).filter(Boolean).join('. ')
}

// A newer notice replaces the one on screen; an older timer must not clear it.
export function dismissNotice(current: BannerNotice | null, seq: number): BannerNotice | null {
  return current?.seq === seq ? null : current
}
