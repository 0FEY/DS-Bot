// Failed-send recovery bar shown above the composer when a message fails to send
// while the user is already typing the next message (or after switching back).
// Never overwrites the user's active draft; lets them Retry, Restore to input, or Dismiss.
// State and reload-guard registration live in `ds-bot/src/client/team-core/drafts.js`.
import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon } from '../../../ds-bot/src/client/icons.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'
import {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  endFailedSendRetry,
  finishInFlightSend,
  flushFailedSends,
  getFailedSends,
  hasPendingFailedAttachments,
  hasUnpersistedFailedSends,
  heldFailedUrls,
  hydrateFailedSends,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  notifyFailedSends,
  pendingFailedByChat,
  persistFailedSends,
  pruneFailedSends,
  reconcileFailedSends,
  recordConfirmedSend,
  registerDraftConfirmReconciler,
  retryingFailedIds,
  revokeUrl,
  setFailedSendsForChat,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
} from '../../../ds-bot/src/client/team-core/drafts.js'
export {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  endFailedSendRetry,
  finishInFlightSend,
  flushFailedSends,
  getFailedSends,
  hasPendingFailedAttachments,
  hasUnpersistedFailedSends,
  heldFailedUrls,
  hydrateFailedSends,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  notifyFailedSends,
  pendingFailedByChat,
  persistFailedSends,
  pruneFailedSends,
  reconcileFailedSends,
  recordConfirmedSend,
  registerDraftConfirmReconciler,
  retryingFailedIds,
  revokeUrl,
  setFailedSendsForChat,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
}

function previewText(entry) {
  const flat = String(entry?.text ?? '').replace(/\s+/g, ' ').trim()
  if (flat !== '') return flat.length > 96 ? `${flat.slice(0, 95)}…` : flat
  const count = entry?.items?.length ?? 0
  if (count === 1) return t('1 attachment')
  if (count > 1) return t('{n} attachments', { n: count })
  return t('Message could not be sent')
}

function statusNoteOf(entry, reconnecting) {
  if (reconnecting) return t('Reconnecting…')
  if (entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) return t('Delivery unconfirmed — check before retrying')
  return null
}

export function FailedSendBar({ items, disabled = false, reconnecting = false, retryingId = null, onRetry, onRestore, onDismiss }) {
  if (!Array.isArray(items) || items.length === 0) return null
  return h('div', { className: 'dsb-failed-list', 'data-failed-sends': '', role: 'region', 'aria-label': t('Failed to send') },
    items.map((entry) => {
      const busy = retryingId === entry.id || isFailedSendRetrying(entry)
      const attCount = entry.items?.length ?? 0
      const hasText = String(entry.text ?? '').trim() !== ''
      const note = statusNoteOf(entry, reconnecting)
      return h('div', {
        key: entry.id,
        className: 'dsb-failed-row',
        role: 'alert',
        'data-phase': entry.phase || undefined,
        'data-reconnecting': reconnecting || undefined,
      },
      h('span', { className: 'dsb-failed-dot', 'aria-hidden': true }),
      h('div', { className: 'dsb-failed-copy' },
        h('div', { className: 'dsb-failed-top' },
          h('span', { className: 'dsb-failed-preview', title: entry.text || undefined }, previewText(entry)),
          hasText && attCount > 0 ? h('span', { className: 'dsb-failed-att' }, attCount === 1 ? t('1 attachment') : t('{n} attachments', { n: attCount })) : null),
        entry.error ? h('span', { className: 'dsb-failed-err' }, entry.error) : null,
        note ? h('span', { className: 'dsb-failed-meta' }, note) : null),
      h('div', { className: 'dsb-failed-acts' },
        h('button', {
          type: 'button',
          className: 'dsb-failed-btn',
          disabled: disabled || busy,
          'aria-busy': busy || undefined,
          'aria-label': t('Retry send'),
          onClick: () => onRetry?.(entry),
        }, busy ? t('Retrying…') : t('Retry')),
        h('button', {
          type: 'button',
          className: 'dsb-failed-btn',
          disabled: disabled || busy,
          'aria-label': t('Restore failed message to input'),
          onClick: () => onRestore?.(entry),
        }, t('Restore to input')),
        h('button', {
          type: 'button',
          className: 'dsb-failed-x',
          disabled: busy,
          'aria-label': t('Dismiss failed message'),
          title: t('Dismiss'),
          onClick: () => onDismiss?.(entry),
        }, h(CloseIcon))))
    }))
}
