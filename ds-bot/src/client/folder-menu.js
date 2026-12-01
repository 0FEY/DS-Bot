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

const normalizeSelection = (workDir, extraDirs = []) => {
  const primary = workDir || ''
  const seen = new Set(primary ? [primary] : [])
  const extras = []
  for (const entry of extraDirs ?? []) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    extras.push(entry)
  }
  return { workDir: primary, extraDirs: extras }
}

const selectionKey = sel => JSON.stringify([sel.workDir, sel.extraDirs])

const sameSelection = (a, b) => a.workDir === b.workDir
  && a.extraDirs.length === b.extraDirs.length
  && a.extraDirs.every((entry, idx) => entry === b.extraDirs[idx])

export const applyFolderOp = (raw, op) => {
  const sel = normalizeSelection(raw.workDir, raw.extraDirs)
  const teamPath = op.teamPath || ''
  if (op.type === 'pickSingle') {
    return { workDir: op.path || '', extraDirs: [] }
  }
  if (op.type === 'collapseSingle') {
    return { workDir: sel.workDir, extraDirs: [] }
  }
  if (op.type === 'resetDefault') {
    if (sel.workDir === '' && sel.extraDirs.length > 0) {
      return { workDir: sel.extraDirs[0], extraDirs: sel.extraDirs.slice(1) }
    }
    return { workDir: '', extraDirs: [] }
  }
  if (op.type === 'remove') {
    if (!op.path) return sel
    if (op.path === sel.workDir) {
      return sel.extraDirs.length > 0
        ? { workDir: sel.extraDirs[0], extraDirs: sel.extraDirs.slice(1) }
        : { workDir: '', extraDirs: [] }
    }
    if (!sel.extraDirs.includes(op.path)) return sel
    return { workDir: sel.workDir, extraDirs: sel.extraDirs.filter(entry => entry !== op.path) }
  }
  if (op.type === 'toggle') {
    const { path } = op
    if (!path) return sel
    if (teamPath && path === teamPath && sel.workDir === '') {
      return sel.extraDirs.length > 0
        ? { workDir: sel.extraDirs[0], extraDirs: sel.extraDirs.slice(1) }
        : sel
    }
    if (path === sel.workDir) {
      return sel.extraDirs.length > 0
        ? { workDir: sel.extraDirs[0], extraDirs: sel.extraDirs.slice(1) }
        : { workDir: '', extraDirs: [] }
    }
    if (sel.extraDirs.includes(path)) {
      return { workDir: sel.workDir, extraDirs: sel.extraDirs.filter(entry => entry !== path) }
    }
    if (sel.workDir === '' && sel.extraDirs.length === 0) {
      return { workDir: path, extraDirs: [] }
    }
    return { workDir: sel.workDir, extraDirs: [...sel.extraDirs, path] }
  }
  if (op.type === 'addMany') {
    let workDir = sel.workDir
    const extraDirs = [...sel.extraDirs]
    for (const path of op.paths ?? []) {
      if (!path) continue
      if (teamPath && path === teamPath && workDir === '') continue
      if (path === workDir || extraDirs.includes(path)) continue
      if (workDir === '' && extraDirs.length === 0) workDir = path
      else extraDirs.push(path)
    }
    return { workDir, extraDirs }
  }
  return sel
}

// Where a Bot, or every member of a group, works. Defaults to single-select (one click
// picks and closes); when `multiple: true`, a compact `Multiple` switch at the top of
// the menu toggles multi-select on demand (and opens enabled whenever 2+ folders exist).
// `team` and private Bots omit the switch and stay strictly single-select.
export function FolderMenu({
  value,
  extraDirs = [],
  maxExtra = MAX_EXTRA_DIRS,
  group = false,
  team = false,
  multiple = false,
  actions,
  run,
  onPick,
  onToggle,
  onResetDefault,
  onCollapseSingle,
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
  const picked = [...(value ? [value] : []), ...(extraDirs ?? []).filter(entry => entry && entry !== value)]
  const extraCount = (extraDirs ?? []).filter(entry => entry && entry !== value).length
  const allowMultiple = multiple && !team && typeof onToggle === 'function'
  const [multiMode, setMultiMode] = useState(extraCount > 0)
  const multi = allowMultiple && multiMode
  const fallback = group ? t("Each Bot's own folder") : t('Team workspace')
  const teamPath = !group && info?.team ? info.team : ''
  const usingDefault = !value
  const totalSelected = picked.length + (usingDefault && extraCount > 0 ? 1 : 0)
  const atLimit = multi && Number.isFinite(maxExtra) && extraCount >= maxExtra

  const isPathChecked = (path) => {
    if (!path) return false
    if (path === value || (extraDirs ?? []).includes(path)) return true
    if (teamPath && path === teamPath && usingDefault) return true
    return false
  }

  const toggle = () => {
    if (isOpen) { close(); return }
    setView('list')
    setProblem('')
    setMultiMode(allowMultiple && extraCount > 0)
    // Projects added in DSH meanwhile show up, so opening asks again.
    void Promise.resolve(actions.folders()).then(setInfo).catch(() => setInfo(last => last ?? { team: null, picker: null, folders: [] }))
    open()
  }
  const choose = (path) => {
    close()
    if (path !== (value ?? '') || extraCount > 0) void onPick?.(path)
  }
  const handleSaveResult = (result) => {
    void Promise.resolve(result).then(
      (ok) => { if (ok === false) setProblem(t('Could not update folders.')) },
      (failure) => { setProblem(failure?.message ?? String(failure)) },
    )
  }
  const toggleMode = () => {
    if (!allowMultiple) return
    setProblem('')
    if (multiMode) {
      setMultiMode(false)
      if (extraCount > 0 && typeof onCollapseSingle === 'function') handleSaveResult(onCollapseSingle())
    } else {
      setMultiMode(true)
    }
  }
  const toggleMulti = (path) => {
    if (!path) return
    const already = isPathChecked(path)
    if (!already && atLimit) {
      setProblem(t('Up to {count} extra folders.', { count: maxExtra }))
      return
    }
    setProblem('')
    handleSaveResult(onToggle(path, { teamPath }))
  }
  const resetDefault = () => {
    setProblem('')
    if (multi && typeof onResetDefault === 'function') {
      handleSaveResult(onResetDefault({ teamPath }))
      return
    }
    choose('')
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
      if (multi && typeof onAddMany === 'function') return onAddMany([path], { teamPath })
      return onPick?.(path)
    }))
  }
  const typed = () => {
    if (multi) {
      const paths = parsePathLines(draft)
      if (paths.length === 0) return
      const next = applyFolderOp({ workDir: value, extraDirs }, { type: 'addMany', paths, teamPath })
      if (Number.isFinite(maxExtra) && next.extraDirs.length > maxExtra) {
        setProblem(t('Up to {count} extra folders.', { count: maxExtra }))
        return
      }
      setProblem('')
      close()
      setDraft('')
      if (typeof onAddMany === 'function') handleSaveResult(onAddMany(paths, { teamPath }))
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
    for (const path of picked) push({ path, title: folderName(path) })
    for (const folder of known) {
      if (multi && usingDefault && teamPath && folder.path === teamPath) continue
      push(folder)
    }
    if (multi && !usingDefault && teamPath) push({ path: teamPath, title: folderName(teamPath) })
    return out
  })()
  const parsedDraft = multi ? parsePathLines(draft) : []
  const hasTopItems = !team || folders.length > 0
  const modeBar = allowMultiple
    ? h(Fragment, null,
      h('div', { className: 'bt-folder-mode' },
        h('span', { className: 'bt-folder-mode-label' }, t('Multiple')),
        h('button', {
          type: 'button',
          role: 'switch',
          className: 'bt-switch bt-folder-mode-switch',
          'aria-checked': multi,
          'aria-label': t('Multiple'),
          onClick: toggleMode,
        }, h('span', { className: 'bt-switch-knob', 'aria-hidden': true }))),
      h('div', { className: 'bt-menu-sep', role: 'separator' }))
    : null
  const listView = h('div', { key: 'list', className: 'bt-folder-view' },
    modeBar,
    team ? null : h('button', {
      type: 'button',
      role: multi ? 'menuitemcheckbox' : 'menuitemradio',
      'aria-checked': usingDefault,
      title: group ? undefined : info?.team ?? undefined,
      onClick: resetDefault,
    },
    h('span', { className: 'bt-folder-copy' },
      h('span', { className: 'bt-menu-label' }, fallback),
      !group && info?.team ? h('span', { className: 'bt-folder-path' }, info.team) : null),
    h(Tick, { on: usingDefault })),
    folders.length > 0 ? h('div', { className: 'bt-model-group', role: 'presentation' }, t('Folders')) : null,
    folders.map((folder) => {
      if (multi) {
        const isPicked = isPathChecked(folder.path)
        const blockedByLimit = !isPicked && atLimit
        return h('button', {
          key: folder.path,
          type: 'button',
          role: 'menuitemcheckbox',
          'aria-checked': isPicked,
          disabled: blockedByLimit,
          title: blockedByLimit ? t('Up to {count} extra folders.', { count: maxExtra }) : folder.path,
          onClick: () => toggleMulti(folder.path),
        },
        h('span', { className: 'bt-folder-copy' }, h('span', { className: 'bt-menu-label' }, folder.title), h('span', { className: 'bt-folder-path' }, folder.path)),
        h(Tick, { on: isPicked }))
      }
      return h('button', { key: folder.path, type: 'button', role: 'menuitemradio', 'aria-checked': folder.path === value, title: folder.path, onClick: () => choose(folder.path) },
        h('span', { className: 'bt-folder-copy' }, h('span', { className: 'bt-menu-label' }, folder.title), h('span', { className: 'bt-folder-path' }, folder.path)),
        h(Tick, { on: folder.path === value }))
    }),
    hasTopItems ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
    info?.picker === 'native' ? h('button', { type: 'button', role: 'menuitem', disabled: atLimit, onClick: pickNative }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Choose a folder…'))) : null,
    info?.picker === 'browse' ? h('button', { type: 'button', role: 'menuitem', onClick: () => browse(value ?? (teamPath || undefined)) }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Browse folders…'))) : null,
    h('button', { type: 'button', role: 'menuitem', disabled: atLimit, onClick: () => { setProblem(''); setDraft(multi ? '' : (value ?? '')); setView('type') } }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, multi ? t('Enter paths…') : t('Enter a path…'))),
    atLimit ? h('div', { className: 'bt-folder-limit' }, t('Up to {count} extra folders.', { count: maxExtra })) : null,
    multi ? h(Fragment, null,
      h('div', { className: 'bt-menu-sep', role: 'separator' }),
      h('button', { type: 'button', className: 'bt-folder-use', onClick: close },
        totalSelected > 0 ? t('Done ({count})', { count: totalSelected }) : t('Done'))) : null)
  const typeView = h('div', { key: 'type', className: 'bt-folder-view' },
    h('button', { type: 'button', className: 'bt-folder-back', onClick: () => { setProblem(''); setView('list') } }, h(ChevronLeftIcon), h('span', { className: 'bt-menu-label' }, t('Back'))),
    multi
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
      disabled: multi ? parsedDraft.length === 0 : draft.trim() === '',
      onClick: typed,
    }, multi ? (parsedDraft.length > 1 ? t('Add {count} folders', { count: parsedDraft.length }) : t('Add folder')) : t('Use this folder')))
  const parent = listing?.crumbs?.length > 1 ? listing.crumbs.at(-2) : undefined
  const inside = listing?.entries?.filter(entry => !entry.hidden) ?? []
  const currentIsPicked = Boolean(listing?.path && isPathChecked(listing.path))
  const currentBlockedByLimit = !currentIsPicked && atLimit
  const browseView = listing ? h('div', { key: `browse:${listing.path}`, className: 'bt-folder-view' },
    h('button', { type: 'button', className: 'bt-folder-back', onClick: () => { setProblem(''); setView('list') } }, h(ChevronLeftIcon), h('span', { className: 'bt-menu-label' }, t('Back'))),
    h('div', { className: 'bt-folder-path bt-folder-here' }, listing.path),
    parent ? h('button', { type: 'button', role: 'menuitem', title: parent.path, onClick: () => browse(parent.path) }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Up one level'))) : null,
    inside.map((entry) => {
      if (!multi) {
        return h('button', { key: entry.path, type: 'button', role: 'menuitem', onClick: () => browse(entry.path) },
          h(FolderIcon), h('span', { className: 'bt-menu-label' }, entry.name), h(ChevronRightIcon))
      }
      const isPicked = isPathChecked(entry.path)
      const blockedByLimit = !isPicked && atLimit
      return h('div', { key: entry.path, className: 'bt-folder-browse-row' },
        h('button', { type: 'button', className: 'bt-folder-browse-nav', title: entry.path, onClick: () => browse(entry.path) },
          h(FolderIcon), h('span', { className: 'bt-menu-label' }, entry.name), h(ChevronRightIcon)),
        h('button', {
          type: 'button',
          role: 'menuitemcheckbox',
          className: 'bt-folder-pick-toggle',
          'aria-checked': isPicked,
          'data-picked': isPicked || undefined,
          disabled: blockedByLimit,
          'aria-label': isPicked ? t('Remove {folder}', { folder: entry.path }) : t('Add {folder}', { folder: entry.path }),
          title: blockedByLimit ? t('Up to {count} extra folders.', { count: maxExtra }) : isPicked ? t('Remove') : t('Add folder'),
          onClick: () => toggleMulti(entry.path),
        }, isPicked ? h(CheckIcon) : h(PlusIcon)))
    }),
    inside.length === 0 ? h('div', { className: 'bt-model-none' }, t('No folders inside.')) : null,
    listing.truncated ? h('div', { className: 'bt-folder-path bt-folder-here' }, t('Some folders are not shown.')) : null,
    atLimit ? h('div', { className: 'bt-folder-limit' }, t('Up to {count} extra folders.', { count: maxExtra })) : null,
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    multi
      ? h('div', { className: 'bt-folder-browse-foot' },
        h('button', {
          type: 'button',
          className: 'bt-folder-use',
          disabled: currentBlockedByLimit,
          onClick: () => toggleMulti(listing.path),
        }, currentIsPicked ? t('Remove this folder') : t('Add this folder')),
        h('button', { type: 'button', className: 'bt-folder-done', onClick: close },
          totalSelected > 0 ? t('Done ({count})', { count: totalSelected }) : t('Done')))
      : h('button', { type: 'button', className: 'bt-folder-use', onClick: () => choose(listing.path) }, t('Use this folder'))) : null
  const shownView = view === 'type' ? typeView : view === 'browse' && browseView ? browseView : listView

  const triggerName = extraCount > 0
    ? `${value ? folderName(value) : fallback} +${extraCount}`
    : value ? folderName(value) : fallback
  const triggerSub = extraCount > 0
    ? picked.map(folderName).join(', ')
    : value || null
  const triggerTitle = extraCount > 0
    ? (usingDefault ? [fallback, ...picked] : picked).join('\n')
    : value

  return h(Fragment, null,
    h('button', {
      ref: button, type: 'button', className: 'bt-model-trigger', 'data-wide': wide || undefined,
      'aria-haspopup': 'menu', 'aria-expanded': isOpen,
      'aria-label': team ? t('Team workspace: {folder}', { folder: value ?? '' }) : t('Working folder: {folder}', { folder: triggerName }),
      title: triggerTitle, onClick: toggle, disabled,
    },
    h('span', { className: 'bt-model-copy' },
      h('span', { className: 'bt-model-name' }, triggerName),
      triggerSub ? h('span', { className: 'bt-model-provider' }, triggerSub) : null),
    h(Caret)),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu bt-folder-menu${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`, role: 'menu', 'aria-label': team ? t('Team workspace') : t('Working folder'), style: shownPlace, 'data-leaving': leaving || undefined },
      shownView,
      problem ? h('div', { className: 'bt-folder-error', role: 'alert' }, problem) : null), document.body) : null)
}

// Unified working-folder picker for a Bot or group: defaults to single-select with a
// `Multiple` switch inside the menu (private Bots stay single-select). Backed atomically
// by `{ workDir, extraDirs }` with optimistic updates, serialized saves, and external rebase.
export function WorkingFolders({
  workDir,
  extraDirs = [],
  group = false,
  multiple = true,
  compact = false,
  wide = false,
  actions,
  run,
  onChange,
  disabled = false,
}) {
  const serverSel = normalizeSelection(workDir, extraDirs)
  const serverKey = selectionKey(serverSel)
  const [optimistic, setOptimistic] = useState(null)
  const committedRef = useRef(serverSel)
  const lastSubmittedKeyRef = useRef(null)
  const pendingQueueRef = useRef([])
  const queueRef = useRef(Promise.resolve())
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const prevServerKeyRef = useRef(serverKey)

  const deriveOptimistic = () => pendingQueueRef.current.reduce(
    (acc, item) => applyFolderOp(acc, item),
    committedRef.current,
  )

  if (prevServerKeyRef.current !== serverKey) {
    prevServerKeyRef.current = serverKey
    if (pendingQueueRef.current.length === 0 || serverKey !== lastSubmittedKeyRef.current) {
      committedRef.current = serverSel
    }
  } else if (pendingQueueRef.current.length === 0 && optimistic === null) {
    committedRef.current = serverSel
  }

  useEffect(() => {
    if (pendingQueueRef.current.length === 0) {
      if (optimistic !== null) setOptimistic(null)
    } else {
      const nextPreview = deriveOptimistic()
      if (!optimistic || !sameSelection(nextPreview, optimistic)) setOptimistic(nextPreview)
    }
  }, [serverKey, optimistic])

  const shown = optimistic ?? serverSel

  const enqueue = (op) => {
    const base = pendingQueueRef.current.length > 0 ? deriveOptimistic() : committedRef.current
    const preview = applyFolderOp(base, op)
    if (sameSelection(preview, base)) return undefined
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
      const next = applyFolderOp(before, entry)
      if (sameSelection(next, before)) return true
      lastSubmittedKeyRef.current = selectionKey(next)
      const result = await onChangeRef.current({ workDir: next.workDir, extraDirs: next.extraDirs })
      if (result === false) return false
      committedRef.current = committedRef.current === before
        ? next
        : applyFolderOp(committedRef.current, entry)
      return result
    })

    const settled = task.then(
      (res) => { dropEntry(); return res },
      (failure) => { dropEntry(); throw failure },
    )
    queueRef.current = settled.catch(() => {})
    return settled
  }

  const picked = [...(shown.workDir ? [shown.workDir] : []), ...shown.extraDirs]
  const showSelectedList = multiple && shown.extraDirs.length > 0

  const menuProps = multiple
    ? {
        value: shown.workDir || undefined,
        extraDirs: shown.extraDirs,
        group,
        multiple: true,
        wide,
        actions,
        run,
        disabled,
        onPick: path => enqueue({ type: 'pickSingle', path }),
        onToggle: (path, meta) => enqueue({ type: 'toggle', path, teamPath: meta?.teamPath }),
        onResetDefault: meta => enqueue({ type: 'resetDefault', teamPath: meta?.teamPath }),
        onCollapseSingle: () => enqueue({ type: 'collapseSingle' }),
        onAddMany: (paths, meta) => enqueue({ type: 'addMany', paths, teamPath: meta?.teamPath }),
      }
    : {
        value: shown.workDir || undefined,
        group,
        multiple: false,
        wide,
        actions,
        run,
        disabled,
        onPick: path => onChangeRef.current({ workDir: path }),
      }

  if (compact) {
    return h(Fragment, null,
      h(FolderMenu, menuProps),
      showSelectedList
        ? h('div', { className: 'bt-folder-chips' },
            picked.map(path => h('span', { key: path, className: 'bt-folder-chip', title: path },
              h('span', { className: 'bt-folder-chip-name' }, folderName(path)),
              disabled ? null : h('button', {
                type: 'button',
                className: 'bt-folder-chip-x',
                'aria-label': t('Remove {folder}', { folder: path }),
                title: t('Remove'),
                onClick: () => { void enqueue({ type: 'remove', path }) },
              }, '×'))))
        : null)
  }

  const totalCount = picked.length + (!shown.workDir && shown.extraDirs.length > 0 ? 1 : 0)
  return h(Fragment, null,
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, showSelectedList ? `${t('Folders')} · ${totalCount}` : t('Folder'))),
      h(FolderMenu, menuProps)),
    showSelectedList
      ? picked.map(path => h('div', { key: path, className: 'bt-set-row bt-bs-row' },
          h('span', { className: 'bt-set-copy', title: path },
            h('span', { className: 'bt-bs-label' }, folderName(path)),
            h('span', { className: 'bt-set-hint bt-folder-path' }, path)),
          h('button', {
            type: 'button', className: 'bt-x', disabled,
            'aria-label': t('Remove {folder}', { folder: path }), title: t('Remove'),
            onClick: () => { void enqueue({ type: 'remove', path }) },
          }, '×')))
      : null)
}

export const FOLDER_CSS = `
.bt-folder-view{display:flex;flex-direction:column;gap:2px;animation:bt-veil-in .14s ease-out}
.bt-folder-mode{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px 3px}
.bt-folder-mode-label{font-size:12px;font-weight:500;color:var(--bt-ink-2)}
.bt-menu .bt-folder-mode-switch{position:relative;flex:none;width:30px;min-width:30px;height:18px;min-height:18px;padding:0;border:0;border-radius:999px;background:var(--bt-line-2)}
.bt-menu .bt-folder-mode-switch:hover{background:var(--bt-line-2)}
.bt-menu .bt-folder-mode-switch[aria-checked=true],.bt-menu .bt-folder-mode-switch[aria-checked=true]:hover{background:var(--bt-accent)}
.bt-menu .bt-folder-mode-switch .bt-switch-knob{top:2px;left:2px;width:14px;height:14px}
.bt-menu .bt-folder-mode-switch[aria-checked=true] .bt-switch-knob{transform:translateX(12px)}
.bt-menu .bt-folder-mode-switch:active:not(:disabled) .bt-switch-knob{width:18px}
.bt-menu .bt-folder-mode-switch[aria-checked=true]:active:not(:disabled) .bt-switch-knob{transform:translateX(8px)}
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
.bt-model-trigger:disabled{opacity:.6;cursor:default}
.bt-folder-error{padding:4px 8px;font-size:12px;line-height:16px;color:var(--bt-danger);overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){.bt-folder-view{animation:none}}
`
