// A message that failed to send while the user was already typing the next one (or had
// switched away), as a Deep View card at the end of the transcript. Never overwrites the
// active draft; lets them Retry, Restore to input, or Dismiss.
// State and reload-guard registration live in `ds-bot/src/client/team-core/drafts.js`.
import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { DeepView } from '../../../ds-bot/src/client/ui/deep-view.js'
export {
  pendingFailedByChat,
  heldFailedUrls,
  inFlightUrls,
  hasPendingFailedAttachments,
  revokeUrl,
  trackFailedUrls,
  trackInFlightUrls,
  pruneFailedSends,
  clearFailedSends,
} from '../../../ds-bot/src/client/team-core/drafts.js'

function previewText(entry) {
  const flat = String(entry?.text ?? '').replace(/\s+/g, ' ').trim()
  if (flat !== '') return flat.length > 96 ? `${flat.slice(0, 95)}…` : flat
  const count = entry?.items?.length ?? 0
  if (count === 1) return t('1 attachment')
  if (count > 1) return t('{n} attachments', { n: count })
  return t('Message could not be sent')
}

export function FailedSendBar({ items, disabled = false, retryingId = null, onRetry, onRestore, onDismiss }) {
  if (!Array.isArray(items) || items.length === 0) return null
  return h('div', { className: 'dsb-failed', 'data-failed-sends': '', role: 'region', 'aria-label': t('Failed to send') },
    items.map((entry) => {
      const busy = retryingId === entry.id
      const attCount = entry.items?.length ?? 0
      const hasText = String(entry.text ?? '').trim() !== ''
      return h('div', { key: entry.id, className: 'bt-q-inline dsb-failed-row' }, h(DeepView, {
        as: 'div',
        wrap: false,
        role: 'alert',
        dotTone: 'danger',
        title: h('span', { className: 'dsb-failed-preview', title: entry.text || undefined }, previewText(entry)),
        badge: hasText && attCount > 0 ? h('span', { className: 'bt-q-badge' }, attCount === 1 ? t('1 attachment') : t('{n} attachments', { n: attCount })) : null,
        error: entry.error || '',
        onDismiss: () => onDismiss?.(entry),
        dismissLabel: t('Dismiss failed message'),
        dismissTitle: t('Dismiss'),
        dismissDisabled: busy,
        buttons: [
          { key: 'restore', label: t('Restore to input'), ariaLabel: t('Restore failed message to input'), disabled: disabled || busy, onClick: () => onRestore?.(entry) },
          { key: 'retry', label: t('Retry'), variant: 'primary', ariaLabel: t('Retry send'), disabled: disabled || busy, onClick: () => onRetry?.(entry) },
        ],
      }))
    }))
}
