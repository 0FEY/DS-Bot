import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, FolderIcon, PencilIcon, PlusIcon } from './icons.js'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { t } from './i18n.js'

export const MAX_EXTRA_DIRS = 8

// The last segment of a host path, Windows or POSIX; a root keeps its own spelling.
export const folderName = path => String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(path)

const Tick = ({ on }) => h('span', { className: 'bt-model-tick', 'aria-hidden': true }, on ? h(CheckIcon) : null)

const parsePathLines = text => [...new Set(String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))]

const applyExtraOp = (list, op, primary) => {
  if (op.type === 'remove') return list.filter(entry => entry !== op.path)
  if (op.type === 'toggle') {
    if (!op.path || op.path === primary) return list
    return list.includes(op.path)
      ? list.filter(entry => entry !== op.path)
      : [...list, op.path]
  }
  if (op.type === 'addMany') {
    const merged = [...list]
    for (const path of op.paths) {
      if (!path || path === primary || merged.includes(path)) continue
      merged.push(path)
    }
    return merged
  }
  return list
}

const sameList = (a, b) => a.length === b.length && a.every((entry, idx) => entry === b[idx])

// Where a Bot, or every member of a group, works. `value` is the saved folder; without
// one a Bot works in the team workspace and a group member in its own folder. `onPick`
// gets the chosen path, or '' for that default. `team` is the menu for the team workspace
// itself, which has no default. `adding` picks one or more extra folders in multi-select
// mode: ticking folders in the list or browser view saves immediately without closing.
export function FolderMenu({
  value,
  selected = [],
  primary,
  max = MAX_EXTRA_DIRS,
  group = false,
  team = false,
  adding = false,
  compact = false,
  actions,
  run,
  onPick,
  onToggle,
  onAddMany,
  wide = false,
  disabled = false,
}) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu()
  const [info, setInfo] = useState(null)
  const [view, setView] = useState('list')
  const [draft, setDraft] = useState('')
  const [listing, setListing] = useState(null)
  const [problem, setProblem] = useState('')
  const multi = adding && typeof onToggle === 'function'
  const effectivePrimary = primary ?? (group ? undefined : info?.team ?? undefined)
  const atLimit = adding && Number.isFinite(max) && selected.length >= max
  const fallback = group ? t("Each Bot's own folder") : t('Team workspace')
  const toggle = () => {
    if (isOpen) { close(); return }
    setView('list')
    setProblem('')
    // Projects added in DSH meanwhile show up, so opening asks again.
    void Promise.resolve(actions.folders()).then(setInfo).catch(() => setInfo(last => last ?? { team: null, picker: null, folders: [] }))
    open()
  }
  const choose = (path) => {
    close()
    if (path !== (value ?? '')) void onPick?.(path)
  }
  const handleSaveResult = (result) => {
    void Promise.resolve(result).then(
      (ok) => { if (ok === false) setProblem(t('Could not update folders.')) },
      (failure) => { setProblem(failure?.message ?? String(failure)) },
    )
  }
  const toggleMulti = (path) => {
    if (!path || path === effectivePrimary) return
    const already = selected.includes(path)
    if (!already && atLimit) {
      setProblem(t('Up to {count} extra folders.', { count: max }))
      return
    }
    setProblem('')
    if (multi) handleSaveResult(onToggle(path))
    else choose(path)
  }
  const browse = (path) => {
    setProblem('')
    void Promise.resolve(actions.folderList(path)).then((next) => { setListing(next); setView('browse') })
      .catch(failure => setProblem(failure?.message ?? String(failure)))
  }
  const pickNative = () => {
    close()
    void run(Promise.resolve(actions.folderPick()).then((path) => {
      if (!path) return undefined
      if (typeof onAddMany === 'function') return onAddMany([path])
      return onPick?.(path)
    }))
  }
  const typed = () => {
    if (adding) {
      const paths = parsePathLines(draft)
      if (paths.length === 0) return
      const fresh = paths.filter(path => path !== effectivePrimary && !selected.includes(path))
      if (Number.isFinite(max) && selected.length + fresh.length > max) {
        setProblem(t('Up to {count} extra folders.', { count: max }))
        return
      }
      setProblem('')
      close()
      setDraft('')
      if (typeof onAddMany === 'function') handleSaveResult(onAddMany(paths))
      else for (const path of paths) void onPick?.(path)
      return
    }
    const path = draft.trim()
    if (path !== '') choose(path)
  }
  const known = info?.folders ?? []
  const folders = (() => {
    const out = []
    const seen = new Set()
    const push = (entry) => {
      if (!entry?.path || seen.has(entry.path)) return
      seen.add(entry.path)
      out.push(entry)
    }
    if (value) push({ path: value, title: folderName(value) })
    if (adding) {
      for (const path of selected) push({ path, title: folderName(path) })
    }
    for (const folder of known) push(folder)
    return out
  })()
  const parsedDraft = adding ? parsePathLines(draft) : []
  const hasTopItems = (!team && !adding) || folders.length > 0
  const listView = h('div', { key: 'list', className: 'bt-folder-view' },
    team || adding ? null : h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': !value, title: group ? undefined : info?.team ?? undefined, onClick: () => choose('') },
      h('span', { className: 'bt-menu-label' }, fallback), h(Tick, { on: !value })),
    folders.length > 0 ? h('div', { className: 'bt-model-group', role: 'presentation' }, t('Folders')) : null,
    folders.map((folder) => {
      if (adding) {
        const isPrimary = Boolean(effectivePrimary) && folder.path === effectivePrimary
        const isPicked = selected.includes(folder.path)
        const blockedByLimit = !isPrimary && !isPicked && atLimit
        return h('button', {
          key: folder.path,
          type: 'button',
          role: 'menuitemcheckbox',
          'aria-checked': isPicked || isPrimary,
          disabled: isPrimary || blockedByLimit,
          title: blockedByLimit ? t('Up to {count} extra folders.', { count: max }) : folder.path,
          onClick: () => toggleMulti(folder.path),
        },
        h('span', { className: 'bt-folder-copy' }, h('span', { className: 'bt-menu-label' }, folder.title), h('span', { className: 'bt-folder-path' }, folder.path)),
        isPrimary ? h('span', { className: 'bt-tag bt-folder-primary-tag' }, t('Working folder')) : h(Tick, { on: isPicked }))
      }
      return h('button', { key: folder.path, type: 'button', role: 'menuitemradio', 'aria-checked': folder.path === value, title: folder.path, onClick: () => choose(folder.path) },
        h('span', { className: 'bt-folder-copy' }, h('span', { className: 'bt-menu-label' }, folder.title), h('span', { className: 'bt-folder-path' }, folder.path)),
        h(Tick, { on: folder.path === value }))
    }),
    hasTopItems ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
    info?.picker === 'native' ? h('button', { type: 'button', role: 'menuitem', disabled: atLimit, onClick: pickNative }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Choose a folder…'))) : null,
    info?.picker === 'browse' ? h('button', { type: 'button', role: 'menuitem', onClick: () => browse(value ?? effectivePrimary) }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Browse folders…'))) : null,
    h('button', { type: 'button', role: 'menuitem', disabled: atLimit, onClick: () => { setProblem(''); setDraft(adding ? '' : (value ?? '')); setView('type') } }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, adding ? t('Enter paths…') : t('Enter a path…'))),
    atLimit ? h('div', { className: 'bt-folder-limit' }, t('Up to {count} extra folders.', { count: max })) : null,
    multi ? h(Fragment, null,
      h('div', { className: 'bt-menu-sep', role: 'separator' }),
      h('button', { type: 'button', className: 'bt-folder-use', onClick: close },
        selected.length > 0 ? t('Done ({count})', { count: selected.length }) : t('Done'))) : null)
  const typeView = h('div', { key: 'type', className: 'bt-folder-view' },
    h('button', { type: 'button', className: 'bt-folder-back', onClick: () => { setProblem(''); setView('list') } }, h(ChevronLeftIcon), h('span', { className: 'bt-menu-label' }, t('Back'))),
    adding
      ? h('textarea', {
          className: 'bt-folder-input bt-folder-textarea',
          autoFocus: true,
          rows: 4,
          value: draft,
          spellCheck: false,
          'aria-label': t('Folder paths'),
          placeholder: t('One folder path per line'),
          onChange: (event) => { setProblem(''); setDraft(event.target.value) },
          onKeyDown: (event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault()
              typed()
            }
          },
        })
      : h('input', {
          className: 'bt-folder-input', autoFocus: true, value: draft, spellCheck: false, 'aria-label': t('Folder path'), placeholder: t('Full path of a folder'),
          onChange: event => setDraft(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) typed() },
        }),
    h('button', {
      type: 'button',
      className: 'bt-folder-use',
      disabled: adding ? parsedDraft.length === 0 : draft.trim() === '',
      onClick: typed,
    }, adding ? (parsedDraft.length > 1 ? t('Add {count} folders', { count: parsedDraft.length }) : t('Add folder')) : t('Use this folder')))
  const parent = listing?.crumbs?.length > 1 ? listing.crumbs.at(-2) : undefined
  const inside = listing?.entries?.filter(entry => !entry.hidden) ?? []
  const currentIsPrimary = Boolean(listing?.path && effectivePrimary && listing.path === effectivePrimary)
  const currentIsPicked = Boolean(listing?.path && selected.includes(listing.path))
  const currentBlockedByLimit = !currentIsPrimary && !currentIsPicked && atLimit
  const browseView = listing ? h('div', { key: `browse:${listing.path}`, className: 'bt-folder-view' },
    h('button', { type: 'button', className: 'bt-folder-back', onClick: () => { setProblem(''); setView('list') } }, h(ChevronLeftIcon), h('span', { className: 'bt-menu-label' }, t('Back'))),
    h('div', { className: 'bt-folder-path bt-folder-here' }, listing.path),
    parent ? h('button', { type: 'button', role: 'menuitem', title: parent.path, onClick: () => browse(parent.path) }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Up one level'))) : null,
    inside.map((entry) => {
      if (!multi) {
        return h('button', { key: entry.path, type: 'button', role: 'menuitem', onClick: () => browse(entry.path) },
          h(FolderIcon), h('span', { className: 'bt-menu-label' }, entry.name), h(ChevronRightIcon))
      }
      const isPrimary = Boolean(effectivePrimary) && entry.path === effectivePrimary
      const isPicked = selected.includes(entry.path)
      const blockedByLimit = !isPrimary && !isPicked && atLimit
      return h('div', { key: entry.path, className: 'bt-folder-browse-row' },
        h('button', { type: 'button', className: 'bt-folder-browse-nav', title: entry.path, onClick: () => browse(entry.path) },
          h(FolderIcon), h('span', { className: 'bt-menu-label' }, entry.name), h(ChevronRightIcon)),
        h('button', {
          type: 'button',
          role: 'menuitemcheckbox',
          className: 'bt-folder-pick-toggle',
          'aria-checked': isPicked || isPrimary,
          'data-picked': isPicked || isPrimary || undefined,
          disabled: isPrimary || blockedByLimit,
          'aria-label': isPrimary ? t('Working folder') : isPicked ? t('Remove {folder}', { folder: entry.path }) : t('Add {folder}', { folder: entry.path }),
          title: isPrimary ? t('Working folder') : blockedByLimit ? t('Up to {count} extra folders.', { count: max }) : isPicked ? t('Remove') : t('Add folder'),
          onClick: () => toggleMulti(entry.path),
        }, isPicked || isPrimary ? h(CheckIcon) : h(PlusIcon)))
    }),
    inside.length === 0 ? h('div', { className: 'bt-model-none' }, t('No folders inside.')) : null,
    listing.truncated ? h('div', { className: 'bt-folder-path bt-folder-here' }, t('Some folders are not shown.')) : null,
    atLimit ? h('div', { className: 'bt-folder-limit' }, t('Up to {count} extra folders.', { count: max })) : null,
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    multi
      ? h('div', { className: 'bt-folder-browse-foot' },
        h('button', {
          type: 'button',
          className: 'bt-folder-use',
          disabled: currentIsPrimary || currentBlockedByLimit,
          onClick: () => toggleMulti(listing.path),
        }, currentIsPrimary ? t('Working folder') : currentIsPicked ? t('Remove this folder') : t('Add this folder')),
        h('button', { type: 'button', className: 'bt-folder-done', onClick: close },
          selected.length > 0 ? t('Done ({count})', { count: selected.length }) : t('Done')))
      : h('button', { type: 'button', className: 'bt-folder-use', onClick: () => choose(listing.path) }, t('Use this folder'))) : null
  const shownView = view === 'type' ? typeView : view === 'browse' && browseView ? browseView : listView
  return h(Fragment, null,
    compact && adding
      ? h('button', {
          ref: button,
          type: 'button',
          className: 'bt-folder-chip bt-folder-chip-add',
          'aria-haspopup': 'menu',
          'aria-expanded': isOpen,
          'aria-label': t('Add extra folders'),
          onClick: toggle,
          disabled,
        }, h(PlusIcon), h('span', null, t('Add folders')))
      : h('button', {
          ref: button, type: 'button', className: 'bt-model-trigger', 'data-wide': wide || undefined,
          'aria-haspopup': 'menu', 'aria-expanded': isOpen, 'aria-label': adding ? t('Add extra folders') : team ? t('Team workspace: {folder}', { folder: value ?? '' }) : t('Working folder: {folder}', { folder: value ?? fallback }),
          title: value, onClick: toggle, disabled,
        },
        h('span', { className: 'bt-model-copy' },
          h('span', { className: 'bt-model-name' }, adding ? t('Add folders') : value ? folderName(value) : fallback),
          value ? h('span', { className: 'bt-model-provider' }, value) : null),
        h(Caret)),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu bt-folder-menu${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`, role: 'menu', 'aria-label': adding ? t('Extra folders') : team ? t('Team workspace') : t('Working folder'), style: shownPlace, 'data-leaving': leaving || undefined },
      shownView,
      problem ? h('div', { className: 'bt-folder-error', role: 'alert' }, problem) : null), document.body) : null)
}

// The folders a Bot, or every member of a group, works in besides its working folder:
// a row with the multi-select menu, then one row each with a remove button. `onSave` gets
// the whole new list. Rapid clicks apply optimistically and execute sequentially so an
// in-flight save never overwrites a newer selection with stale props.
export function ExtraFolders({ value = [], primary, group = false, local = false, compact = false, actions, run, onSave, disabled = false }) {
  const [optimistic, setOptimistic] = useState(null)
  const committedRef = useRef(value)
  const lastSubmittedKeyRef = useRef(null)
  const pendingQueueRef = useRef([])
  const queueRef = useRef(Promise.resolve())
  const primaryRef = useRef(primary)
  primaryRef.current = primary
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const valueKey = value.join('\0')
  const prevValueKeyRef = useRef(valueKey)

  const deriveOptimistic = () => pendingQueueRef.current.reduce(
    (acc, item) => applyExtraOp(acc, item, primaryRef.current),
    committedRef.current,
  )

  if (prevValueKeyRef.current !== valueKey) {
    prevValueKeyRef.current = valueKey
    // External updates (e.g. from another drawer/settings view or a Bot tool) always rebase
    // our committed baseline so queued saves merge into the newest server list instead of
    // overwriting concurrent additions. Ignore our own echoed write.
    if (pendingQueueRef.current.length === 0 || valueKey !== lastSubmittedKeyRef.current) {
      committedRef.current = value
    }
  } else if (pendingQueueRef.current.length === 0 && optimistic === null) {
    committedRef.current = value
  }

  useEffect(() => {
    if (pendingQueueRef.current.length === 0) {
      if (optimistic !== null) setOptimistic(null)
    } else {
      const nextPreview = deriveOptimistic()
      if (!optimistic || !sameList(nextPreview, optimistic)) setOptimistic(nextPreview)
    }
  }, [valueKey, optimistic])

  const shown = optimistic ?? value

  const enqueue = (op) => {
    const base = pendingQueueRef.current.length > 0 ? deriveOptimistic() : committedRef.current
    const preview = applyExtraOp(base, op, primaryRef.current)
    if (sameList(preview, base)) return undefined
    const entry = { ...op }
    pendingQueueRef.current = [...pendingQueueRef.current, entry]
    setOptimistic(preview)

    const dropEntry = () => {
      pendingQueueRef.current = pendingQueueRef.current.filter(item => item !== entry)
      if (pendingQueueRef.current.length === 0) setOptimistic(null)
      else setOptimistic(deriveOptimistic())
    }

    const task = queueRef.current.then(async () => {
      const before = committedRef.current
      const next = applyExtraOp(before, entry, primaryRef.current)
      if (sameList(next, before)) return true
      lastSubmittedKeyRef.current = next.join('\0')
      const result = await onSaveRef.current(next)
      if (result === false) return false
      // If an external value update arrived while this save was in flight, rebase this
      // operation onto the newer committed baseline rather than reverting to `next`.
      committedRef.current = committedRef.current === before
        ? next
        : applyExtraOp(committedRef.current, entry, primaryRef.current)
      return result
    })

    const settled = task.then(
      (res) => { dropEntry(); return res },
      (failure) => { dropEntry(); throw failure },
    )
    queueRef.current = settled.catch(() => {})
    return settled
  }

  const togglePath = path => enqueue({ type: 'toggle', path })
  const addPaths = paths => enqueue({ type: 'addMany', paths })
  const removePath = path => enqueue({ type: 'remove', path })

  if (compact) {
    return h('div', { className: 'bt-folder-chips' },
      shown.map(path => h('span', { key: path, className: 'bt-folder-chip', title: path },
        h('span', { className: 'bt-folder-chip-name' }, folderName(path)),
        disabled ? null : h('button', {
          type: 'button',
          className: 'bt-folder-chip-x',
          'aria-label': t('Remove {folder}', { folder: path }),
          title: t('Remove'),
          onClick: () => { void removePath(path) },
        }, '×'))),
      h(FolderMenu, {
        adding: true,
        compact: true,
        group,
        selected: shown,
        primary,
        actions,
        run,
        disabled,
        onToggle: togglePath,
        onAddMany: addPaths,
        onPick: path => addPaths([path]),
      }))
  }

  const hint = group
    ? t('Every member also reads and changes files here, without asking you each time.')
    : local
      ? t('The Bot also works in these project folders.')
      : t('The Bot also reads and changes files here, without asking you each time.')
  return h(Fragment, null,
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, shown.length > 0 ? `${t('Extra folders')} · ${shown.length}` : t('Extra folders')),
        h('span', { className: 'bt-set-hint' }, hint)),
      h(FolderMenu, {
        adding: true,
        group,
        selected: shown,
        primary,
        actions,
        run,
        disabled,
        onToggle: togglePath,
        onAddMany: addPaths,
        onPick: path => addPaths([path]),
      })),
    shown.map(path => h('div', { key: path, className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy', title: path },
        h('span', { className: 'bt-bs-label' }, folderName(path)),
        h('span', { className: 'bt-set-hint bt-folder-path' }, path)),
      h('button', {
        type: 'button', className: 'bt-x', disabled,
        'aria-label': t('Remove {folder}', { folder: path }), title: t('Remove'),
        onClick: () => { void removePath(path) },
      }, '×'))))
}

export const FOLDER_CSS = `
.bt-folder-view{display:flex;flex-direction:column;gap:2px;animation:bt-veil-in .14s ease-out}
.bt-folder-copy{flex:1;display:flex;flex-direction:column;min-width:0}
.bt-folder-copy .bt-menu-label{flex:none}
.bt-folder-path{min-width:0;font-size:11px;line-height:14px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-folder-here{padding:0 8px 4px;white-space:normal;overflow-wrap:anywhere}
.bt-menu .bt-folder-back{color:var(--bt-ink-2);font-weight:500}
.bt-folder-input{height:30px;margin:2px 4px;padding:0 8px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13px;outline:none;box-sizing:border-box}
.bt-folder-textarea{height:auto;min-height:84px;padding:6px 8px;resize:vertical;line-height:18px}
.bt-folder-input:focus{border-color:var(--bt-accent)}
.bt-menu .bt-folder-use{justify-content:center;font-weight:500;color:var(--bt-accent)}
.bt-menu .bt-folder-use:disabled{color:var(--bt-ink-3);cursor:default;background:none}
.bt-menu .bt-folder-done{justify-content:center;color:var(--bt-ink-2);font-weight:500}
.bt-folder-primary-tag{flex:none;font-size:11px}
.bt-folder-limit{padding:4px 8px 2px;font-size:11px;line-height:15px;color:var(--bt-ink-3)}
.bt-folder-browse-row{display:flex;align-items:center;gap:2px}
.bt-menu .bt-folder-browse-nav{flex:1;min-width:0}
.bt-menu .bt-folder-pick-toggle{flex:none;width:28px;min-width:28px;height:28px;padding:0;justify-content:center;border-radius:6px;color:var(--bt-ink-2)}
.bt-menu .bt-folder-pick-toggle[data-picked]{color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 12%,transparent)}
.bt-menu .bt-folder-pick-toggle:disabled{color:var(--bt-ink-3);background:none;cursor:default}
.bt-folder-browse-foot{display:flex;align-items:center;gap:4px}
.bt-folder-browse-foot>button{flex:1}
.bt-folder-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.bt-folder-chip{display:inline-flex;align-items:center;gap:4px;max-width:100%;height:26px;padding:0 8px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:12px;line-height:16px}
.bt-folder-chip-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-folder-chip-x{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-right:-2px;padding:0;border:0;border-radius:999px;background:none;color:var(--bt-ink-3);font:inherit;font-size:13px;line-height:1;cursor:pointer}
.bt-folder-chip-x:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-folder-chip-add{border-style:dashed;background:none;color:var(--bt-ink-2);cursor:pointer}
.bt-folder-chip-add:hover{background:var(--bt-hover);color:var(--bt-ink);border-color:var(--bt-line-2)}
.bt-folder-chip-add:disabled{opacity:.6;cursor:default}
.bt-folder-chip-add svg{width:12px;height:12px;flex:none}
.bt-model-trigger:disabled{opacity:.6;cursor:default}
.bt-folder-error{padding:4px 8px;font-size:12px;line-height:16px;color:var(--bt-danger);overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){.bt-folder-view{animation:none}}
`
