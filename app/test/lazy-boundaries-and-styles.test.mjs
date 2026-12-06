// Regression tests for PR #2447 review findings:
// 1. Chat-shared and cross-page CSS must be available without opening sibling Settings pages.
// 2. Retryable React.lazy boundaries for Terminal, SettingsDialog, Settings pages, and SettingsPalette.
// 3. Locale load failure diagnostics & retryability; deep-link scroll settle on late sibling resize.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const appDir = fileURLToPath(new URL('..', import.meta.url))

function clickEl(el) {
  el.dispatchEvent({
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() {},
  })
}

function readEagerCssText() {
  return [
    readFileSync(new URL('../../ds-bot/src/client/styles.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/connectors.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/feedback.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/privacy-page.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/bot-settings.js', import.meta.url), 'utf8'),
  ].join('\n')
}

test('eager chat and shell styles cover ConnectorDock, MailForm, Privacy/Feedback links, and CommandPalette keycaps without opening Settings', () => {
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  assert.doesNotMatch(mainSrc, /APPEARANCE_PAGE_CSS/, 'main.js must not eagerly import APPEARANCE_PAGE_CSS')
  assert.doesNotMatch(mainSrc, /SHORTCUTS_PAGE_CSS/, 'main.js must not eagerly import SHORTCUTS_PAGE_CSS')

  const eagerCss = readEagerCssText()
  assert.match(eagerCss, /\.bt-connector-mark\{[^}]*--bt-mark-ink:/, 'ConnectorDock/MailDock mark ink must live in eager CSS')
  assert.match(eagerCss, /\.bt-provider-pair\{[^}]*grid-template-columns:/, 'MailForm Other-mail 2-column grid must live in eager CSS')
  assert.match(eagerCss, /\.bt-about-link\{/, 'PrivacyPage/AboutPage external link layout must live in eager CSS')
  assert.match(eagerCss, /\.bt-fb-primary:disabled\{/, 'FeedbackPage disabled primary button style must live in eager CSS')
  assert.match(eagerCss, /\.bt-kbd\{/, 'CommandPalette KeyCaps style must live in eager CSS')
  assert.match(eagerCss, /\.bt-palette-kbd\{/, 'CommandPalette shortcut alignment must live in eager CSS')
})

test('lazy Settings page wrappers install all cross-page CSS dependencies and avoid duplicate SERVICES_CSS', () => {
  const lazySrc = readFileSync(new URL('../ui/src/settings-pages-lazy.js', import.meta.url), 'utf8')
  assert.match(lazySrc, /ImPage[\s\S]*CONNECTORS_PAGE_CSS/, 'ImPage must explicitly install CONNECTORS_PAGE_CSS alongside IM_CSS')
  assert.doesNotMatch(lazySrc, /SERVICES_CSS/, 'DeepSeekServicesPage already injects SERVICES_CSS inline; lazy wrapper must not duplicate it')
  assert.match(lazySrc, /APPEARANCE_PAGE_CSS/, 'AppearancePage lazy wrapper must install APPEARANCE_PAGE_CSS on demand')
  assert.match(lazySrc, /SHORTCUTS_PAGE_CSS/, 'ShortcutsPage lazy wrapper must install SHORTCUTS_PAGE_CSS on demand')
  // B1: multi-chunk pages (ImPage, OverviewPage) must use independent per-chunk loaders
  // so retrying one failed chunk never bypasses sibling chunk loads or ensureStyle().
  assert.match(lazySrc, /loadImChunk/, 'ImPage should use an independent chunk loader for im-page')
  assert.match(lazySrc, /loadConnectorsChunk/, 'ImPage should use an independent chunk loader for connectors-page')
  assert.match(lazySrc, /loadOverviewChunk/, 'OverviewPage should use an independent chunk loader for settings-overview')
  assert.match(lazySrc, /loadProvidersChunk/, 'OverviewPage should use an independent chunk loader for providers-page')
  // Non-blocking: SHORTCUTS_PAGE_CSS must not duplicate .bt-kbd* rules already in eager SHELL_CSS.
  const shortcutsSrc = readFileSync(new URL('../../ds-bot/src/client/shortcuts-page.js', import.meta.url), 'utf8')
  const shortcutsCss = shortcutsSrc.slice(shortcutsSrc.indexOf('export const SHORTCUTS_PAGE_CSS'))
  assert.doesNotMatch(shortcutsCss, /\.bt-kbd\{|\.bt-kbd-group\{|\.bt-palette-kbd\{/, 'SHORTCUTS_PAGE_CSS must not duplicate .bt-kbd* rules from SHELL_CSS')
})

test('createChunkLoader passes bustedUrl to parameterized custom loaders instead of bypassing them (B1)', async () => {
  const { createChunkLoader } = await import('../ui/src/retryable-lazy.js')
  const calls = []
  const loader = createChunkLoader((ctx) => {
    calls.push({ attempt: ctx.attempt, bustedUrl: ctx.bustedUrl, hasImportBusted: typeof ctx.importBusted === 'function' })
    if (ctx.attempt === 0) {
      return Promise.reject(new Error('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/im-page-abc.js'))
    }
    return Promise.resolve({ ImPage: () => null, styled: true })
  }, /\/im-page(?:-[^/?#]+)?\.js(?:$|[?#])/i)

  await assert.rejects(() => loader(0), /im-page-abc\.js/)
  const recovered = await loader(1)
  assert.equal(recovered.styled, true, 'custom loader body and side effects must still execute on retry')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].attempt, 0)
  assert.equal(calls[0].bustedUrl, null)
  assert.equal(calls[1].attempt, 1)
  assert.equal(calls[1].bustedUrl, 'http://127.0.0.1:4123/assets/im-page-abc.js?retry=1')
  assert.equal(calls[1].hasImportBusted, true)
})

test('SlotErrorBoundary retries once with busting, then switches to Reload window and self-heals on resetKey change (B2)', async () => {
  const { createRetryableLazy, reloadWindowSafely } = await import('../ui/src/retryable-lazy.js')
  const { SlotErrorBoundary } = await import('../ui/src/slots.js')
  const { keepDraft } = await import('../../ds-bot/src/client/draft-keep.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}
  try {
    // 1. Sub-chunk failure persists across bust retry -> switches to Reload window.
    let attempts = 0
    let reloadClicks = 0
    const PoisonedLazy = createRetryableLazy((attempt) => {
      attempts += 1
      return Promise.reject(new Error(`poisoned static sub-chunk vendor-xterm (attempt ${attempt})`))
    }, mod => mod.Target)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        slotName: 'workspace:terminal',
        resetKey: 'terminal:s1',
        onError: () => { PoisonedLazy.reset() },
        onRetry: () => { PoisonedLazy.reset() },
        onReload: () => { reloadClicks += 1 },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading…') },
        React.createElement(PoisonedLazy))))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })

    assert.equal(attempts, 1)
    let btn = container.querySelector('.dsb-slot-error')?.querySelector('button')
    assert.equal(btn?.textContent, 'Retry', 'first failure should offer Retry')

    // Click Retry -> attempt 1 still fails (simulating poisoned static sub-chunk).
    await React.act(async () => {
      clickEl(btn)
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(attempts, 2)
    btn = container.querySelector('.dsb-slot-error')?.querySelector('button')
    assert.equal(btn?.textContent, 'Reload window', 'persistent failure after bust retry must switch to Reload window')

    await React.act(async () => { clickEl(btn) })
    assert.equal(reloadClicks, 1, 'clicking Reload window must invoke reload')

    // 2. Switching resetKey (e.g. switching sessions) without clicking Retry self-heals because onError reset Lazy.
    let selfHealAttempts = 0
    let failFirst = true
    const SelfHealLazy = createRetryableLazy((attempt) => {
      selfHealAttempts += 1
      if (failFirst) return Promise.reject(new Error(`transient #${attempt}`))
      return Promise.resolve({ Target: () => React.createElement('div', { className: 'healed-view' }, `Healed #${attempt}`) })
    }, mod => mod.Target)

    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        key: 'self-heal',
        slotName: 'workspace:terminal',
        resetKey: 'terminal:sh-1',
        onError: () => { SelfHealLazy.reset() },
        onRetry: () => { SelfHealLazy.reset() },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading…') },
        React.createElement(SelfHealLazy))))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(selfHealAttempts, 1)
    assert.ok(container.querySelector('.dsb-slot-error'))

    // Chunk recovers and user switches to session s2 without clicking Retry.
    failFirst = false
    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        key: 'self-heal',
        slotName: 'workspace:terminal',
        resetKey: 'terminal:sh-2',
        onError: () => { SelfHealLazy.reset() },
        onRetry: () => { SelfHealLazy.reset() },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading…') },
        React.createElement(SelfHealLazy))))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(selfHealAttempts, 2)
    assert.equal(container.querySelector('.healed-view')?.textContent, 'Healed #1')

    // 3. reloadWindowSafely flushes any debounced composer draft into localStorage before calling location.reload().
    const origLocation = globalThis.location
    const origStorage = globalThis.localStorage
    const store = new Map()
    globalThis.localStorage = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: k => { store.delete(k) },
    }
    let reloaded = 0
    globalThis.location = { reload() { reloaded += 1 } }
    try {
      keepDraft({ chatId: 'bot-1', part: 'p1', text: 'unsent draft text', files: [] }, globalThis.localStorage, { deferMs: 5000 })
      reloadWindowSafely()
      assert.equal(reloaded, 1)
      const stored = JSON.parse(globalThis.localStorage.getItem(STORAGE.drafts) ?? '{}')
      assert.equal(stored['bot-1']?.text, 'unsent draft text', 'debounced draft must be flushed before reload')
    } finally {
      globalThis.location = origLocation
      globalThis.localStorage = origStorage
    }

    await React.act(async () => { root.unmount() })
    container.remove()
  } finally {
    console.error = origErr
  }
})

test('createLocale holds previous display language until switched dictionary registers (no English flash) and bumps getSnapshot().revision', async () => {
  const { createLocale } = await import('../ui/src/locale.js')
  const store = new Map()
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  }
  const locale = createLocale('zh-CN', { storage })
  locale.register('ds-bot', 'zh', { Settings: '设置' })
  const translate = locale.bind('ds-bot')
  assert.equal(translate('Settings'), '设置')

  const events = []
  locale.subscribe(ev => events.push({ ...ev, revision: locale.getSnapshot().revision }))

  // Switch to Japanese before ja dictionary arrives: active updates, but rendered copy stays Chinese (no English flash).
  locale.setLocale('ja')
  assert.equal(locale.getLocale().active, 'ja')
  assert.equal(translate('Settings'), '设置', 'must hold previous language while new dictionary is still loading')
  assert.equal(typeof events.at(-1)?.revision, 'number', 'getSnapshot().revision should increment on switch')

  // Once Japanese dictionary registers, copy switches directly from Chinese to Japanese.
  locale.register('ds-bot', 'ja', { Settings: '設定' })
  assert.equal(translate('Settings'), '設定')
  assert.ok(events.at(-1).revision > events[0].revision)

  // Switching to English takes effect immediately (English needs no dictionary).
  locale.setLocale('en')
  assert.equal(translate('Settings'), 'Settings')
  locale.dispose()
})

test('createRetryableLazy + SlotErrorBoundary recovers from dynamic import failure on Retry in real React DOM', async () => {
  const { createRetryableLazy } = await import('../ui/src/retryable-lazy.js')
  const { SlotErrorBoundary } = await import('../ui/src/slots.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}
  try {
    let attempts = 0
    let shouldFail = true
    const LazyView = createRetryableLazy((attempt) => {
      attempts += 1
      if (shouldFail) return Promise.reject(new Error(`chunk load failed #${attempt}`))
      return Promise.resolve({ Target: () => React.createElement('div', { className: 'recovered-view' }, `Recovered on attempt ${attempt}`) })
    }, mod => mod.Target)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        slotName: 'test:lazy',
        resetKey: 'k1',
        onRetry: () => { LazyView.reset() },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', { className: 'dsb-rp-empty' }, 'Loading…') },
        React.createElement(LazyView))))
    })
    // Wait for rejected import microtask + React error boundary settle.
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })

    assert.equal(attempts, 1)
    const errBox = container.querySelector('.dsb-slot-error')
    assert.ok(errBox, 'error boundary must render local failure UI')
    const retryBtn = errBox.querySelector('button')
    assert.ok(retryBtn, 'error boundary must expose Retry button')

    // Recover the dynamic import and click Retry.
    shouldFail = false
    await React.act(async () => {
      clickEl(retryBtn)
      await new Promise(r => setTimeout(r, 20))
    })

    assert.equal(attempts, 2)
    assert.equal(container.querySelector('.dsb-slot-error'), null, 'error UI must clear after successful retry')
    assert.equal(container.querySelector('.recovered-view')?.textContent, 'Recovered on attempt 1')

    await React.act(async () => { root.unmount() })
    container.remove()
  } finally {
    console.error = origErr
  }
})

test('WorkspacePaneBody terminal uses SlotErrorBoundary, Loading fallback, and retryable lazy loader without duplicate reset', () => {
  const rpSrc = readFileSync(new URL('../ui/src/right-panel.js', import.meta.url), 'utf8')
  assert.match(rpSrc, /createRetryableLazy/, 'right-panel.js must use createRetryableLazy for WorkspaceTerminal')
  assert.match(rpSrc, /slotName:\s*['"]workspace:terminal['"]/, 'terminal pane must be isolated by a local SlotErrorBoundary')
  assert.match(rpSrc, /className:\s*['"]dsb-rp-empty['"][\s\S]*t\(['"]Loading…['"]\)/, 'terminal Suspense fallback must use .dsb-rp-empty Loading…')
  assert.match(rpSrc, /onError:\s*\(\)\s*=>\s*\{\s*WorkspaceTerminal\.reset\?\.\(\)\s*\}/, 'terminal SlotErrorBoundary onError must reset the lazy loader')
  assert.doesNotMatch(rpSrc, /onRetry:\s*\(\)\s*=>\s*\{\s*WorkspaceTerminal\.reset\?\.\(\)\s*\}/, 'terminal SlotErrorBoundary must not double-call WorkspaceTerminal.reset in both onError and onRetry')
  const pagesSrc = readFileSync(new URL('../ui/src/settings-pages-lazy.js', import.meta.url), 'utf8')
  assert.match(pagesSrc, /onError:\s*\(\)\s*=>\s*\{\s*Lazy\.reset\(\)\s*\}/, 'LazySettingsPage onError must reset the lazy loader')
  assert.doesNotMatch(pagesSrc, /onRetry:\s*\(\)\s*=>\s*\{\s*Lazy\.reset\(\)\s*\}/, 'LazySettingsPage must not double-call Lazy.reset in both onError and onRetry')
})

test('reloadWindowSafely reloads immediately without attachments and confirms before discarding unsent attachments (B4)', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { reloadWindowSafely } from './app/ui/src/retryable-lazy.js'",
        "export { ReloadConfirmHost } from './ds-bot/src/client/reload-recovery.js'",
        "export { forgetKeptFiles, hasKeptDraftFiles, keepDraft } from './ds-bot/src/client/draft-keep.js'",
      ].join('\n'),
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const store = new Map()
  const fakeStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: k => { store.delete(k) },
  }
  let reloaded = 0
  const fakeLocation = { reload() { reloaded += 1 } }
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: fakeStorage,
    location: fakeLocation,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  const { reloadWindowSafely, ReloadConfirmHost, forgetKeptFiles, hasKeptDraftFiles, keepDraft } = mod.exports

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let mounted = true
  try {
    forgetKeptFiles()
    await React.act(async () => {
      root.render(React.createElement(ReloadConfirmHost))
    })

    // 1. No unsent attachments -> reloads immediately without confirmation dialog.
    assert.equal(hasKeptDraftFiles(), false)
    await React.act(async () => { reloadWindowSafely() })
    assert.equal(reloaded, 1, 'should reload immediately when no unsent attachments exist')
    assert.equal(document.querySelector('[role="alertdialog"]'), null, 'no dialog when no attachments exist')

    // 2. Stage an in-memory attachment (e.g. long folded paste) -> shows confirmation dialog.
    keepDraft({
      chatId: 'bot-paste',
      part: 'p1',
      text: '',
      files: [{ kind: 'file', file: { name: 'paste-1.txt' }, pastedText: 'long log content' }],
    }, fakeStorage)
    assert.equal(hasKeptDraftFiles(), true)

    await React.act(async () => { reloadWindowSafely() })
    assert.equal(reloaded, 1, 'must NOT reload immediately when unsent attachments exist')
    const dialog = document.querySelector('[role="alertdialog"]')
    assert.ok(dialog, 'must show confirmation alertdialog when unsent attachments exist')
    assert.match(dialog.textContent, /Unsent attachments will be removed/, 'dialog must warn about unsent attachments')

    // Cancel keeps attachments intact and does not reload.
    const buttons = [...dialog.querySelectorAll('button')]
    const cancelBtn = buttons.find(b => b.textContent === 'Cancel')
    const reloadBtn = buttons.find(b => b.textContent === 'Reload window')
    assert.ok(cancelBtn, 'confirmation dialog must offer Cancel button')
    assert.ok(reloadBtn, 'confirmation dialog must offer Reload window button')

    // Focus starts on Cancel and Tab / Shift+Tab wrap within the dialog (useModalFocusTrap).
    assert.equal(document.activeElement, cancelBtn, 'initial focus must land on Cancel')
    document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true, preventDefault() {}, stopPropagation() {} })
    assert.equal(document.activeElement, reloadBtn, 'Shift+Tab from Cancel must wrap to Reload window')
    document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: false, preventDefault() {}, stopPropagation() {} })
    assert.equal(document.activeElement, cancelBtn, 'Tab from Reload window must wrap back to Cancel')

    await React.act(async () => {
      clickEl(cancelBtn)
      await new Promise(r => setTimeout(r, 200))
    })
    assert.equal(reloaded, 1, 'canceling confirmation must not reload')
    assert.equal(hasKeptDraftFiles(), true, 'canceling must preserve unsent attachments')
    assert.equal(document.querySelector('[role="alertdialog"]'), null, 'dialog must close after cancel')

    // Re-trigger and confirm -> reloads window.
    await React.act(async () => { reloadWindowSafely() })
    const dialog2 = document.querySelector('[role="alertdialog"]')
    assert.ok(dialog2)
    const confirmBtn = [...dialog2.querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    assert.ok(confirmBtn, 'confirmation dialog must offer Reload window confirm button')
    await React.act(async () => { clickEl(confirmBtn) })
    assert.equal(reloaded, 2, 'confirming dialog must reload window')

    await React.act(async () => { root.unmount() })
    mounted = false
    container.remove()

    // 3. No host mounted AND no globalThis.confirm -> non-silent onBlocked feedback, no reload, attachments kept.
    let blockedReason = null
    const outcome = reloadWindowSafely({ onBlocked: (reason) => { blockedReason = reason } })
    assert.equal(outcome, 'blocked', 'must return blocked when neither confirmation host nor confirm() is available')
    assert.equal(reloaded, 2, 'must not reload when confirmation cannot be shown')
    assert.equal(hasKeptDraftFiles(), true, 'must keep attachments when reload is blocked')
    assert.match(String(blockedReason), /Unsent attachments will be removed/, 'must report visible warning via onBlocked')
  } finally {
    if (mounted) await React.act(async () => { root.unmount() })
    container.remove()
    forgetKeptFiles()
  }
})

test('reloadWindowSafely guards failed-send bar attachments when composer is empty and allows reload once cleared', async () => {
  const teamSrc = readFileSync(new URL('../ui/src/team.js', import.meta.url), 'utf8')
  assert.match(teamSrc, /from ['"]\.\/failed-send-bar\.js['"]/, 'team.js must eagerly import failed-send-bar.js so the reload guard registers on boot')

  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { reloadWindowSafely } from './app/ui/src/retryable-lazy.js'",
        "export { pendingFailedByChat, hasPendingFailedAttachments, hasUnpersistedFailedSends, upsertFailedSend, clearFailedSends, pruneFailedSends } from './app/ui/src/failed-send-bar.js'",
        "export { ReloadConfirmHost } from './ds-bot/src/client/reload-recovery.js'",
        "export { forgetKeptFiles, hasKeptDraftFiles } from './ds-bot/src/client/draft-keep.js'",
      ].join('\n'),
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const store = new Map()
  const fakeStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: k => { store.delete(k) },
  }
  let reloaded = 0
  const fakeLocation = { reload() { reloaded += 1 } }
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: fakeStorage,
    location: fakeLocation,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  const {
    reloadWindowSafely,
    pendingFailedByChat,
    hasPendingFailedAttachments,
    hasUnpersistedFailedSends,
    upsertFailedSend,
    clearFailedSends,
    pruneFailedSends,
    ReloadConfirmHost,
    forgetKeptFiles,
    hasKeptDraftFiles,
  } = mod.exports

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let mounted = true
  try {
    forgetKeptFiles()
    clearFailedSends()
    await React.act(async () => {
      root.render(React.createElement(ReloadConfirmHost))
    })

    // Composer is empty, failed send has only text (no attachments) -> direct reload.
    assert.equal(hasKeptDraftFiles(), false)
    pendingFailedByChat.set('bot-text-only', [{ id: 'fail-text', text: 'hello', items: [], error: 'network' }])
    assert.equal(hasPendingFailedAttachments(), false)
    assert.equal(reloadWindowSafely(), 'reloaded')
    assert.equal(reloaded, 1)
    clearFailedSends()

    // Composer is STILL empty, one failed send with an attachment sits in pendingFailedByChat.
    pendingFailedByChat.set('bot-failed-att', [{
      id: 'fail-1',
      text: 'see attached',
      items: [{ id: 'att-1', name: 'report.pdf', size: 1024, isImage: false, file: { name: 'report.pdf' } }],
      error: 'offline',
    }])
    assert.equal(hasKeptDraftFiles(), false)
    assert.equal(hasPendingFailedAttachments(), true)

    let outcome = null
    await React.act(async () => { outcome = reloadWindowSafely() })
    assert.equal(outcome, 'confirming', 'must open confirm host instead of silently reloading failed-send attachment')
    assert.equal(reloaded, 1, 'must NOT reload immediately when failed-send bar holds an attachment')
    const dialog = document.querySelector('[role="alertdialog"]')
    assert.ok(dialog, 'must render confirmation dialog for failed-send attachment')
    assert.match(dialog.textContent, /Unsent attachments will be removed/)

    // Cancel preserves failed send and does not reload.
    const cancelBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Cancel')
    await React.act(async () => {
      clickEl(cancelBtn)
      await new Promise(r => setTimeout(r, 200))
    })
    assert.equal(reloaded, 1)
    assert.equal(hasPendingFailedAttachments(), true)
    assert.equal(document.querySelector('[role="alertdialog"]'), null)

    // Confirming reloads the window.
    await React.act(async () => { outcome = reloadWindowSafely() })
    assert.equal(outcome, 'confirming')
    const confirmBtn = [...document.querySelector('[role="alertdialog"]').querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    await React.act(async () => { clickEl(confirmBtn) })
    assert.equal(reloaded, 2, 'confirming dialog must proceed with reload')

    // Without host or globalThis.confirm, returns blocked without calling reload.
    await React.act(async () => { root.unmount() })
    mounted = false
    container.remove()
    let blockedReason = null
    outcome = reloadWindowSafely({ onBlocked: (reason) => { blockedReason = reason } })
    assert.equal(outcome, 'blocked', 'must block when neither host nor confirm() exists')
    assert.equal(reloaded, 2, 'blocked reload must not call location.reload')
    assert.match(String(blockedReason), /Unsent attachments will be removed/)

    // Pruning / dismissing the failed send clears the guard and allows direct reload again.
    pruneFailedSends(['bot-failed-att'])
    assert.equal(hasPendingFailedAttachments(), false)
    assert.equal(reloadWindowSafely(), 'reloaded')
    assert.equal(reloaded, 3, 'dismissing/pruning failed sends must allow direct reload again')

    // PR #3128 R51 P2-2: Unpersisted pure-text failed send opens ReloadConfirmHost with
    // explicit message-loss warning (not attachment-only copy).
    const origSetItem = fakeStorage.setItem
    fakeStorage.setItem = () => { throw new Error('QuotaExceededError') }
    try {
      const persisted = upsertFailedSend('bot-unpersisted-text', { id: 'fail-unpersisted', text: 'unsaved pure text', items: [], error: 'offline' })
      assert.equal(persisted, false)
      assert.equal(hasPendingFailedAttachments(), false)
      assert.equal(hasUnpersistedFailedSends(), true)

      const container2 = document.createElement('div')
      document.body.appendChild(container2)
      const root2 = createRoot(container2)
      try {
        await React.act(async () => { root2.render(React.createElement(ReloadConfirmHost)) })
        await React.act(async () => { outcome = reloadWindowSafely() })
        assert.equal(outcome, 'confirming')
        const dialog2 = document.querySelector('[role="alertdialog"]')
        assert.ok(dialog2)
        assert.match(dialog2.textContent, /Unsent messages could not be saved and will be lost/)
        assert.doesNotMatch(dialog2.textContent, /^.*Unsent attachments will be removed\.$/)
      } finally {
        await React.act(async () => { root2.unmount() })
        container2.remove()
      }
    } finally {
      fakeStorage.setItem = origSetItem
      clearFailedSends()
    }
  } finally {
    if (mounted) await React.act(async () => { root.unmount() })
    container.remove()
    clearFailedSends()
    forgetKeptFiles()
  }
})

test('SettingsPalette failure in SettingsDialog is caught locally without unmounting SettingsDialog', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SettingsDialog } from './ds-bot/src/client/settings.js'",
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'palette-fail-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives', namespace: 'stub' }))
        bundler.onResolve({ filter: /settings-pages\.js$/ }, () => ({ path: 'pages', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'primitives') {
            return { contents: 'export const IconAgentPresetOutlineMedium = () => null; export const IconArchiveOutlineMedium = () => null; export const IconSettingsOutlineMedium = () => null; export const IconUserOutlineMedium = () => null; export const RiskConfirmation = () => null;\n', loader: 'js' }
          }
          return {
            contents: `
              import { createElement as h } from 'react'
              const ok = name => () => h('div', { 'data-page': name }, name)
              export const OverviewPage = ok('overview')
              export const AboutPage = ok('about')
              export const ApiPage = ok('api')
              export const AppearancePage = ok('appearance')
              export const BotModelsPage = ok('bot-models')
              export const BotSettingsForm = ok('bot-settings')
              export const BrowserPage = ok('browser')
              export const CapabilitiesPage = ok('capabilities')
              export const CloudAccountPage = ok('cloud-account')
              export const ComputerPage = ok('computer')
              export const ConnectorsPage = ok('connectors')
              export const CreateBot = ok('create-bot')
              export const DeepSeekServicesPage = ok('services')
              export const FeedbackPage = ok('feedback')
              export const GroupSettingsForm = ok('group-settings')
              export const ImPage = ok('im')
              export const KeptPrivateSection = ok('kept-private')
              export const LocalAgentsPage = ok('local-agents')
              export const NewGroupForm = ok('new-group')
              export const PhonePage = ok('phone')
              export const PluginsPage = ok('plugins')
              export const PrivacyPage = ok('privacy')
              export const ProviderPage = ok('provider')
              export const ProvidersPage = ok('providers')
              export const SchedulesPage = ok('schedules')
              export const SecretsPage = ok('secrets')
              export const ShortcutsPage = ok('shortcuts')
              export const UsagePage = ok('usage')
              export function SettingsPalette() {
                globalThis.__paletteAttempts = (globalThis.__paletteAttempts || 0) + 1
                if (globalThis.__paletteFail) throw new Error('settings-palette chunk failed')
                return h('div', { className: 'bt-palette-ok' }, 'Palette Ready')
              }
              SettingsPalette.reset = () => { globalThis.__paletteResets = (globalThis.__paletteResets || 0) + 1 }
            `,
            loader: 'js',
          }
        })
      },
    }],
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const origErr = console.error
  console.error = () => {}
  try {
    const mod = { exports: {} }
    const sandbox = {
      module: mod,
      exports: mod.exports,
      __paletteFail: true,
      __paletteAttempts: 0,
      __paletteResets: 0,
      window: globalThis.window,
      document: globalThis.document,
      navigator: globalThis.navigator,
      localStorage: globalThis.localStorage,
      console: { ...console, error() {} },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: cb => setTimeout(cb, 0),
      cancelAnimationFrame: clearTimeout,
      require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
    }
    sandbox.globalThis = sandbox
    runInNewContext(outputFiles[0].text, sandbox)
    const { SettingsDialog } = mod.exports

    let outerCaught = null
    class OuterBoundary extends React.Component {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      componentDidCatch(err) { outerCaught = err }
      render() { return this.state.failed ? React.createElement('div', null, 'OUTER_FAILED') : this.props.children }
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const roster = { bots: [], rooms: [], byId: {}, roomsById: {}, models: [], prefs: {} }
    const actions = { openSettings() {}, closeSettings() {}, folders: async () => ({}) }

    await React.act(async () => {
      root.render(React.createElement(OuterBoundary, null,
        React.createElement(SettingsDialog, { page: 'overview', roster, actions })))
    })

    const searchBtn = container.querySelector('.bt-set-search')
    assert.ok(searchBtn, 'Settings search button should exist')
    await React.act(async () => {
      clickEl(searchBtn)
    })

    assert.equal(outerCaught, null, 'SettingsPalette failure must NOT bubble out of SettingsDialog')
    assert.ok(container.querySelector('.bt-settings'), 'SettingsDialog must remain mounted after palette failure')
    assert.ok(sandbox.__paletteResets >= 1, 'SettingsPalette.reset() must be called so next attempt retries')
    assert.match(container.textContent, /could not be shown|error/i, 'Settings should surface a palette load error')

    // Now chunk recovers -> clicking Search again succeeds and renders the palette.
    sandbox.__paletteFail = false
    await React.act(async () => {
      clickEl(container.querySelector('.bt-set-search'))
    })
    assert.ok(container.querySelector('.bt-palette-ok'), 'retrying SettingsPalette after recovery must succeed')

    await React.act(async () => { root.unmount() })
    container.remove()
  } finally {
    console.error = origErr
  }
})

test('i18n logs diagnostics on locale load failure instead of swallowing silently', () => {
  const i18nSrc = readFileSync(new URL('../../ds-bot/src/client/i18n.js', import.meta.url), 'utf8')
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  assert.doesNotMatch(i18nSrc, /ensureLocale\([^)]*\)\.catch\(\(\) => \{\}\)/, 'i18n.js must log locale load failures instead of empty catch')
  assert.doesNotMatch(mainSrc, /ensureLocale\([^)]*\)\.catch\(\(\) => \{\}\)/, 'main.js must log initial locale load failures instead of empty catch')
})

test('Settings multi-part deep-link scroll observes sibling resize after 420ms until user scrolls', () => {
  const settingsSrc = readFileSync(new URL('../../ds-bot/src/client/settings.js', import.meta.url), 'utf8')
  assert.match(settingsSrc, /ResizeObserver/, 'settings.js should observe part container resizes so late lazy siblings do not push deep-linked targets out of view')
})

test('createRetryableLazy.preload renders synchronously on first mount, deduplicates loads, preserves mounted identity, and isolates preload failures', async () => {
  const { createRetryableLazy, scheduleIdlePreload } = await import('../ui/src/retryable-lazy.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  // 1. Preload before first render -> renders synchronously on first mount without ever showing Suspense fallback.
  let loadCount = 0
  let fallbackShown = 0
  const Fallback = () => { fallbackShown += 1; return React.createElement('div', { className: 'suspense-fallback' }, 'Loading…') }
  const Preloaded = createRetryableLazy(async (attempt) => {
    loadCount += 1
    return { Panel: ({ label }) => React.createElement('div', { className: 'instant-panel' }, `${label}#${attempt}`) }
  }, mod => mod.Panel)

  assert.equal(Preloaded.isLoaded(), false)
  // Concurrent preload() calls must deduplicate into one loader invocation.
  const [c1, c2] = await Promise.all([Preloaded.preload(), Preloaded.preload()])
  assert.equal(typeof c1, 'function')
  assert.equal(c1, c2)
  assert.equal(loadCount, 1)
  assert.equal(Preloaded.isLoaded(), true)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: React.createElement(Fallback) },
        React.createElement(Preloaded, { label: 'inbox' })))
    })
    assert.equal(fallbackShown, 0, 'preloaded component must bypass Suspense fallback completely on first mount')
    assert.equal(container.querySelector('.instant-panel')?.textContent, 'inbox#0')

    // 2. Non-preloaded mount must keep stable element type across re-renders (no unmount/remount after resolving).
    let mounts = 0
    const StatefulView = ({ tick }) => {
      React.useEffect(() => { mounts += 1 }, [])
      return React.createElement('div', { className: 'stateful-view' }, `tick:${tick}`)
    }
    const Deferred = createRetryableLazy(async () => ({ View: StatefulView }), mod => mod.View)
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'wait') },
        React.createElement(Deferred, { tick: 1 })))
      await new Promise(r => setTimeout(r, 10))
    })
    assert.equal(mounts, 1)
    assert.equal(Deferred.isLoaded(), true)
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'wait') },
        React.createElement(Deferred, { tick: 2 })))
    })
    assert.equal(mounts, 1, 're-rendering after lazy resolution must never change fiber type or remount the view')
    assert.equal(container.querySelector('.stateful-view')?.textContent, 'tick:2')

    // 3. Failed preload swallows error, leaves attempt at 0, and lets a later preload/render succeed cleanly.
    let failNext = true
    const Flaky = createRetryableLazy(async (attempt) => {
      if (failNext) throw new Error(`offline#${attempt}`)
      return { Ok: () => React.createElement('div', { className: 'flaky-ok' }, `ok#${attempt}`) }
    }, mod => mod.Ok)
    assert.equal(await Flaky.preload(), null)
    assert.equal(Flaky.attempt(), 0, 'failed preload must not poison attempt counter')
    assert.equal(Flaky.isLoaded(), false)
    failNext = false
    assert.equal(typeof (await Flaky.preload()), 'function')
    assert.equal(Flaky.isLoaded(), true)

    // 4. reset() invalidates in-flight preload so stale resolutions cannot populate the new attempt epoch.
    let resolveStale
    const StaleGuarded = createRetryableLazy((attempt) => {
      if (attempt === 0) return new Promise((resolve) => { resolveStale = resolve })
      return Promise.resolve({ V: () => React.createElement('div', null, `fresh#${attempt}`) })
    }, mod => mod.V)
    const pendingStale = StaleGuarded.preload()
    await Promise.resolve()
    StaleGuarded.reset()
    assert.equal(StaleGuarded.attempt(), 1)
    resolveStale({ V: () => React.createElement('div', null, 'stale#0') })
    await pendingStale
    assert.equal(StaleGuarded.isLoaded(), false, 'stale preload settling after reset() must not mark new epoch loaded')

    // 5. scheduleIdlePreload no-ops in React act() test environment.
    let ran = false
    const cancel = scheduleIdlePreload(() => { ran = true }, 0)
    await new Promise(r => setTimeout(r, 15))
    cancel()
    assert.equal(ran, false, 'scheduleIdlePreload must no-op when IS_REACT_ACT_ENVIRONMENT is true')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R3 P2-1: failed-send-bar-lazy reloads chunk after initial import failure on ChatErrorBoundary Retry and direct remount', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  // Bundle the real failed-send-bar-lazy.js + ChatErrorBoundary with an injectable dynamic import hook
  // so we can deterministically fail the first chunk load and succeed on retry/remount.
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { FailedSendBar } from './ui/src/lazy-client/failed-send-bar-lazy.js'
        export { ChatErrorBoundary } from './ui/src/error-boundary.js'
      `,
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'inject-failed-send-bar-import',
      setup(bundler) {
        bundler.onResolve({ filter: /ds-bot\/src\/client\/error-boundary\.js$/ }, () => ({
          path: 'error-boundary-stub',
          namespace: 'stub',
        }))
        bundler.onLoad({ filter: /^error-boundary-stub$/, namespace: 'stub' }, () => ({
          contents: 'export const renderCardErrorFallback = () => null',
          loader: 'js',
        }))
        bundler.onLoad({ filter: /failed-send-bar-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../failed-send-bar.js')",
            '() => globalThis.__TEST_LOAD_FAILED_SEND_BAR__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in failed-send-bar-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  let loadCalls = 0
  let shouldFail = true
  let retriedEntries = []
  const RealFailedSendBar = ({ items, onRetry }) => React.createElement(
    'div',
    { className: 'dsb-failed-bar', 'data-failed-sends': '' },
    items.map(item => React.createElement(
      'button',
      { key: item.id, type: 'button', className: 'dsb-failed-retry', onClick: () => onRetry?.(item) },
      `Retry ${item.text}`,
    )),
  )
  globalThis.__TEST_LOAD_FAILED_SEND_BAR__ = () => {
    loadCalls += 1
    if (shouldFail) return Promise.reject(new Error(`chunk load failed #${loadCalls}`))
    return Promise.resolve({ FailedSendBar: RealFailedSendBar })
  }

  const modExports = {}
  const mod = { exports: modExports }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => {
      if (id === 'react') return React
      throw new Error(`Unexpected require: ${id}`)
    },
    mod,
    modExports,
  )
  const { FailedSendBar, ChatErrorBoundary } = mod.exports

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const origErr = console.error
  console.error = () => {}
  try {
    const failedItem = { id: 'f1', text: 'unsent msg', items: [], phase: 'delivered-unknown' }
    const ComposerShell = () => React.createElement(
      'div',
      { className: 'composer-shell' },
      React.createElement(FailedSendBar, { items: [failedItem], onRetry: item => retriedEntries.push(item.id) }),
      React.createElement('textarea', { className: 'composer-input', defaultValue: 'draft' }),
    )

    // 1. First mount fails chunk load -> ChatErrorBoundary catches and shows Retry button.
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, { name: 'composer', variant: 'compact' }, React.createElement(ComposerShell)))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, 1)
    assert.equal(container.querySelector('.composer-input'), null, 'boundary should show fallback while failed')
    const retryBtn = container.querySelector('button')
    assert.ok(retryBtn && /Retry/i.test(retryBtn.textContent), 'ChatErrorBoundary should offer Retry')

    // 2. Chunk becomes available -> click Retry on ChatErrorBoundary -> remounts, reloads chunk, restores input & FailedSendBar!
    shouldFail = false
    await React.act(async () => {
      clickEl(retryBtn)
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, 2, 'ErrorBoundary Retry must re-invoke chunk loader')
    assert.ok(container.querySelector('.composer-input'), 'composer input must be restored after Retry')
    const failedRetryBtn = container.querySelector('.dsb-failed-retry')
    assert.ok(failedRetryBtn, 'FailedSendBar must render after Retry succeeds')
    await React.act(async () => { clickEl(failedRetryBtn) })
    assert.deepEqual(retriedEntries, ['f1'], 'FailedSendBar Retry action must remain functional')

    // 3. Also verify direct unmount + remount without ErrorBoundary.onRetry reloads after failure.
    FailedSendBar.reset()
    shouldFail = true
    const callsBeforeDirect = loadCalls
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, { name: 'direct', variant: 'compact' },
        React.createElement(FailedSendBar, { items: [failedItem] })))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, callsBeforeDirect + 1)
    await React.act(async () => { root.render(null) })
    shouldFail = false
    await React.act(async () => {
      root.render(React.createElement(FailedSendBar, { items: [failedItem] }))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, callsBeforeDirect + 2, 'direct remount after failure must reload chunk')
    assert.ok(container.querySelector('.dsb-failed-bar'))
  } finally {
    console.error = origErr
    delete globalThis.__TEST_LOAD_FAILED_SEND_BAR__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R3 P2-2: classic-lazy ClassicPromptTrace keeps mounted after first open and preserves Older steps pagination & step selection across tab switches', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const traceRequests = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.endpoint === 'session-trace') {
      traceRequests.push(body.payload)
      const beforeSeq = body.payload.beforeSeq
      if (beforeSeq === 10) {
        const chosen = body.payload.turn === 1 && body.payload.step === 1
          ? { turn: 1, step: 1 }
          : { turn: 1, step: 2 }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              sessionId: 'classic-s1',
              steps: [{ turn: 1, step: 1 }, { turn: 1, step: 2 }],
              nextBeforeSeq: null,
              selected: chosen,
              prompt: { header: null, system: null, messages: [{ id: `m-${chosen.turn}-${chosen.step}`, role: 'user', content: [{ type: 'text', text: `older page turn ${chosen.turn} step ${chosen.step}` }] }], omitted: { header: false, system: false, messages: 0 } },
            },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            sessionId: 'classic-s1',
            steps: [{ turn: 2, step: 1 }],
            nextBeforeSeq: 10,
            selected: { turn: 2, step: 1 },
            prompt: { header: null, system: null, messages: [{ id: 'm-2-1', role: 'user', content: [{ type: 'text', text: 'latest page turn 2 step 1' }] }], omitted: { header: false, system: false, messages: 0 } },
          },
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const { ClassicPromptTrace } = await import('../ui/src/lazy-client/classic-lazy.js')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const data = {
    cursor: { subscribe: () => () => {}, getSnapshot: () => 20 },
  }
  const panelProps = { id: 'panel-trace', role: 'tabpanel' }

  try {
    // 1. Initially inactive -> returns null without fetching.
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: false, panelProps }))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(traceRequests.length, 0)
    assert.equal(container.querySelector('.dsb-classic-trace'), null)

    // 2. Open Prompt trace -> loads latest page (turn 2 step 1) with Older steps button.
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: true, panelProps }))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(traceRequests.length, 1)
    assert.equal(traceRequests[0].beforeSeq, undefined)
    assert.match(container.textContent, /latest page turn 2 step 1/)

    // 3. Click "Older steps" -> loads page beforeSeq=10, then select Turn 1 · Step 1.
    const olderBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Older steps')
    assert.ok(olderBtn, 'Older steps button must be present')
    await React.act(async () => {
      clickEl(olderBtn)
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(traceRequests.at(-1).beforeSeq, 10)
    assert.match(container.textContent, /older page turn 1 step 2/)

    const stepSelect = container.querySelector('select')
    assert.ok(stepSelect, 'Model step selector must be present')
    await React.act(async () => {
      stepSelect.value = '1:1'
      stepSelect.dispatchEvent({ type: 'change', bubbles: true, target: stepSelect, currentTarget: stepSelect })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(traceRequests.at(-1).beforeSeq, 10)
    assert.equal(traceRequests.at(-1).turn, 1)
    assert.equal(traceRequests.at(-1).step, 1)
    assert.match(container.textContent, /older page turn 1 step 1/)

    // 4. Switch back to Conversation (active: false) -> panel stays mounted (hidden), no reset!
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: false, panelProps }))
      await new Promise(r => setTimeout(r, 20))
    })
    const sectionHidden = container.querySelector('.dsb-classic-trace')
    assert.ok(sectionHidden, 'ClassicPromptTrace must remain mounted when deactivated')
    assert.equal(sectionHidden.hidden, true)

    // 5. Switch back to Prompt trace (active: true) -> MUST preserve beforeSeq=10 and step 1:1 (NOT reset to latest page)!
    const countBeforeReopen = traceRequests.length
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: true, panelProps }))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.ok(traceRequests.length > countBeforeReopen)
    assert.equal(traceRequests.at(-1).beforeSeq, 10, 'reopening Prompt trace must keep Older steps beforeSeq')
    assert.equal(traceRequests.at(-1).turn, 1, 'reopening Prompt trace must keep selected turn')
    assert.equal(traceRequests.at(-1).step, 1, 'reopening Prompt trace must keep selected step')
    assert.match(container.textContent, /older page turn 1 step 1/)
  } finally {
    globalThis.fetch = origFetch
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R54 P1-4: feedback-lazy renders ErrorToast synchronously without dynamic chunk load so toast errors never unmount the app', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const shimSrc = readFileSync(new URL('../ui/src/lazy-client/feedback-lazy.js', import.meta.url), 'utf8')
  assert.doesNotMatch(shimSrc, /\bimport\s*\(/, 'feedback-lazy must keep lightweight ErrorToast inline without dynamic import')
  assert.match(shimSrc, /error-toast\.js/, 'feedback-lazy must re-export ErrorToast from error-toast.js')

  const { outputFiles } = await build({
    stdin: {
      contents: "export { ErrorToast } from './app/ui/src/lazy-client/feedback-lazy.js'",
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', outputFiles[0].text)
  fn((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  }, mod, mod.exports)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const dismissed = []
  const opened = []
  try {
    await React.act(async () => {
      root.render(React.createElement(mod.exports.ErrorToast, {
        useUi: pick => pick({ toast: { token: 1, text: 'Action failed' } }),
        actions: { dismissToast: id => dismissed.push(id), openSettings: tab => opened.push(tab) },
      }))
    })
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast must render synchronously on first toast')
    assert.match(alert.textContent, /Action failed/)
    const detailsBtn = alert.querySelector('.bt-toast-link')
    assert.ok(detailsBtn)
    await React.act(async () => { clickEl(detailsBtn) })
    assert.deepEqual(dismissed, [1])
    assert.deepEqual(opened, ['feedback'])
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R57 P2-2: text-annotation-lazy fires onReady on lazy chunk mount so Chat SelectionActionHost clamps left to measured width without resize', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { outputFiles } = await build({
    stdin: {
      contents: "export { TextSelectionAction, composeQuotedMessage, quotePreviewText } from './ui/src/lazy-client/text-annotation-lazy.js'",
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'delay-text-annotation',
      setup(bundler) {
        bundler.onLoad({ filter: /text-annotation-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          return {
            contents: src.replace(
              "() => import('../../../../ds-bot/src/client/text-annotation.js')",
              '() => globalThis.__TEST_LOAD_TEXT_ANNOTATION__()',
            ),
            loader: 'js',
          }
        })
      },
    }],
  })

  let resolveChunk
  globalThis.__TEST_LOAD_TEXT_ANNOTATION__ = () => new Promise((resolve) => { resolveChunk = resolve })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
    mod,
    mod.exports,
  )

  // Verify synchronous quote helpers match contract.
  assert.equal(mod.exports.composeQuotedMessage([{ quote: 'hi', note: 'n' }], 'body'), '> hi\n\nn\n\nbody')
  assert.equal(mod.exports.quotePreviewText('hello world', 5), 'hell…')

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let readyCalls = 0
  let measuredLeft = null
  const vw = 360
  const selRect = { left: 300, width: 40, top: 100, bottom: 120 }
  const Host = () => {
    const hostRef = React.useRef(null)
    const [left, setLeft] = React.useState(null)
    const place = React.useCallback(() => {
      const w = hostRef.current?.querySelector?.('.action-bar') ? 252 : 210
      const next = Math.max(12, Math.min(vw - w - 12, Math.round(selRect.left + selRect.width / 2 - w / 2)))
      measuredLeft = next
      setLeft(next)
    }, [])
    React.useLayoutEffect(() => { place() }, [place])
    const onReady = React.useCallback(() => { readyCalls += 1; place() }, [place])
    return React.createElement('div', { ref: hostRef, 'data-left': String(left) },
      React.createElement(mod.exports.TextSelectionAction, { onReady }))
  }
  try {
    await React.act(async () => {
      root.render(React.createElement(Host))
      await new Promise(r => setTimeout(r, 10))
    })
    assert.equal(readyCalls, 0, 'onReady must not fire while lazy chunk is suspended')
    assert.equal(measuredLeft, 138, 'fallback 210 width clamps to 138 before chunk loads')

    await React.act(async () => {
      resolveChunk({ TextSelectionAction: () => React.createElement('div', { className: 'action-bar' }, 'Copy Quote') })
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(readyCalls, 1, 'onReady must fire immediately when lazy chunk mounts')
    assert.equal(measuredLeft, 96, 'host must re-clamp left to 96 for actual 252 width without resize')
  } finally {
    delete globalThis.__TEST_LOAD_TEXT_ANNOTATION__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})
