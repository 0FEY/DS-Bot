import { Component as ReactComponent, Fragment, createElement as h } from 'react'
import { noteClientError } from './diagnostics.js'
import { t } from './i18n.js'

const HAS_COMPONENT = typeof ReactComponent === 'function'
const BaseComponent = HAS_COMPONENT ? ReactComponent : class {}

const ViewAlertIcon = () => h('svg', {
  width: 16,
  height: 16,
  viewBox: '0 0 20 20',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
},
h('path', { d: 'M10 3.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z' }),
h('path', { d: 'M10 9.25v4' }),
h('path', { d: 'M10 6.6h.01' }))

export function renderCardErrorFallback({ key, name = 'card', title, message, onRetry } = {}) {
  return h('div', {
    ...(key !== undefined ? { key } : {}),
    className: 'bt-q-inline',
  },
  h('section', {
    className: 'dv-view dv-q bt-card-error',
    role: 'alert',
    'data-boundary': name,
  },
  h('div', { className: 'dv-view-head' },
    h('p', { className: 'dv-view-title' }, title || t('View'))),
  h('div', { className: 'dv-view-body' },
    h('div', { className: 'dv-widget-stack' },
      h('div', { className: 'dv-view-callout', 'data-tone': 'bad' },
        h('span', { className: 'dv-view-callout-icon', 'aria-hidden': true }, h(ViewAlertIcon)),
        h('div', { className: 'dv-view-callout-text' }, message || t('This view could not be shown.'))),
      typeof onRetry === 'function'
        ? h('div', { className: 'dv-q-foot' },
          h('button', {
            type: 'button',
            className: 'dv-q-btn bt-card-error-retry',
            onClick: onRetry,
          }, t('Retry')))
        : null))))
}

export function reportCardError(name, error, actions, componentStack = '') {
  console.error(`ds-bot: card '${name}' failed`, error, componentStack)
  try {
    noteClientError(`card:${name}`, error)
  } catch { /* diagnostics must never crash recovery */ }
  try {
    actions?.telemetryClientError?.({
      errorName: typeof error?.name === 'string' ? error.name : 'Error',
      errorCode: typeof error?.code === 'string' ? error.code : undefined,
      where: `card.${name}`,
      stack: typeof error?.stack === 'string' ? error.stack : undefined,
    })
  } catch { /* telemetry must never crash recovery */ }
}

// Lightweight per-card / per-cell ErrorBoundary for chat cards in `cells.js`.
// Isolates any throwing tool/question/view card to a compact fallback with Retry
// instead of taking down the surrounding transcript or application window.
export class CellErrorBoundary extends BaseComponent {
  constructor(props) {
    super(props)
    this.state = {
      failed: false,
      resetKey: props?.resetKey,
      retryCount: 0,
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
    }
  }

  componentDidCatch(error, info) {
    const name = this.props?.name || 'card'
    reportCardError(name, error, this.props?.actions, info?.componentStack ?? '')
    try {
      this.props?.onError?.(error, info)
    } catch { /* caller hook must never crash recovery */ }
  }

  retry = () => {
    this.setState(prev => ({
      failed: false,
      retryCount: (prev?.retryCount ?? 0) + 1,
    }))
  }

  render() {
    if (!this.state?.failed) {
      return (this.state?.retryCount ?? 0) > 0
        ? h(Fragment, { key: this.state.retryCount }, this.props.children)
        : this.props.children
    }
    return renderCardErrorFallback({
      name: this.props?.name || 'card',
      message: this.props?.message,
      onRetry: this.retry,
    })
  }
}

export function safeRenderCard(render, { key, name = 'card', resetKey, actions } = {}) {
  try {
    return wrapCellBoundary(render(), { key, name, resetKey, actions })
  } catch (error) {
    reportCardError(name, error, actions)
    return renderCardErrorFallback({ key, name })
  }
}

export function wrapCellBoundary(node, { key, name, resetKey, actions } = {}) {
  if (node === null || node === undefined) return node
  if (!HAS_COMPONENT) return node
  return h(CellErrorBoundary, {
    ...(key !== undefined ? { key } : {}),
    name,
    resetKey,
    actions,
  }, node)
}
