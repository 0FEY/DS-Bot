import { Component, Fragment, createElement as h } from 'react'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { reloadWindowSafely } from './retryable-lazy.js'

/**
 * Resilient, theme-aware ErrorBoundary for chat views, headers, docks, and cards.
 * Resets automatically when `resetKey` changes (e.g. switching conversations/sessions)
 * and supports in-place Retry (plus Reload window if Retry fails again).
 */
export class ChatErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = {
      failed: false,
      resetKey: props?.resetKey,
      retryCount: 0,
      remountNonce: 0,
      reloadNotice: null,
    }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props, state) {
    if (!state || props?.resetKey === state.resetKey) return null
    return {
      failed: false,
      resetKey: props?.resetKey,
      retryCount: 0,
      reloadNotice: null,
    }
  }

  componentDidUpdate() {
    // Once a recovered child commits cleanly, clear the per-incident retry counter while
    // keeping `remountNonce` unchanged so a later independent crash still offers in-place Retry
    // without remounting the healthy child.
    if (!this.state.failed && (this.state.retryCount ?? 0) > 0) {
      this.setState({ retryCount: 0 })
    }
  }

  componentDidCatch(error, info) {
    const name = this.props?.name || 'chat'
    console.error(`ds-bot: ${name} view failed`, error, info?.componentStack ?? '')
    try {
      noteClientError?.(`ui:${name}`, error)
    } catch { /* diagnostics must never crash recovery */ }
    try {
      this.props?.actions?.telemetryClientError?.({
        errorName: typeof error?.name === 'string' ? error.name : 'Error',
        errorCode: typeof error?.code === 'string' ? error.code : undefined,
        where: `ui.${name}`,
        stack: typeof error?.stack === 'string' ? error.stack : undefined,
      })
    } catch { /* telemetry must never crash recovery */ }
    try {
      this.props?.onError?.(error, info)
    } catch { /* caller callback must never crash recovery */ }
  }

  retry = () => {
    try {
      this.props?.onRetry?.()
    } catch { /* ignore retry hook failure */ }
    this.setState(prev => ({
      failed: false,
      retryCount: (prev?.retryCount ?? 0) + 1,
      remountNonce: (prev?.remountNonce ?? 0) + 1,
      reloadNotice: null,
    }))
  }

  reload = () => {
    if (typeof this.props?.onReload === 'function') {
      this.props.onReload()
      return
    }
    reloadWindowSafely({
      onBlocked: (reason) => { this.setState({ reloadNotice: reason }) },
    })
  }

  render() {
    if (!this.state.failed) {
      return (this.state.remountNonce ?? 0) > 0
        ? h(Fragment, { key: this.state.remountNonce }, this.props.children)
        : this.props.children
    }
    const variant = this.props?.variant ?? 'pane'
    const needsReload = (this.state.retryCount ?? 0) >= 1
    const defaultMessage = variant === 'compact'
      ? t('This view could not be shown.')
      : t('Couldn’t load this conversation')
    const message = this.state.reloadNotice ?? this.props?.message ?? defaultMessage

    if (variant === 'compact') {
      return h('div', {
        className: 'dsb-card-error',
        role: 'alert',
        'data-boundary': this.props?.name || 'card',
      },
      h('span', { className: 'dsb-card-error-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-card-error-text' }, message),
      h('div', { className: 'dsb-card-error-actions' },
        needsReload
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.reload }, t('Reload window'))
          : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry'))))
    }

    return h('div', {
      className: 'dsb-chat-error',
      role: 'alert',
      'data-boundary': this.props?.name || 'chat',
    },
    h('div', { className: 'dsb-chat-error-card' },
      h('div', { className: 'dsb-chat-error-head' },
        h('span', { className: 'dsb-card-error-dot', 'aria-hidden': true }),
        h('span', { className: 'dsb-chat-error-text' }, message)),
      h('div', { className: 'dsb-chat-error-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry')),
        needsReload
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.reload }, t('Reload window'))
          : null)))
  }
}

/**
 * Compact per-card / per-dock ErrorBoundary that isolates a single failing card
 * without interrupting surrounding messages, sibling cards, or the composer.
 */
export class CardErrorBoundary extends ChatErrorBoundary {
  render() {
    if (!this.state.failed) return super.render()
    const prevVariant = this.props.variant
    if (prevVariant !== undefined) return super.render()
    const needsReload = (this.state.retryCount ?? 0) >= 1
    const message = this.state.reloadNotice ?? this.props?.message ?? t('This view could not be shown.')
    return h('div', {
      className: 'dsb-card-error',
      role: 'alert',
      'data-boundary': this.props?.name || 'card',
    },
    h('span', { className: 'dsb-card-error-dot', 'aria-hidden': true }),
    h('span', { className: 'dsb-card-error-text' }, message),
    h('div', { className: 'dsb-card-error-actions' },
      needsReload
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.reload }, t('Reload window'))
        : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry'))))
  }
}
