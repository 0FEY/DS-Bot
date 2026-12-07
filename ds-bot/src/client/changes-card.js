// A group opens the Bot's conversation and its recorded turn in DSH's review tab.
import { createElement as h } from 'react'
import { DiffIcon } from './icons.js'
import { t } from './i18n.js'
import { DeepView } from './ui/deep-view.js'

// The names a row shows before it counts the rest. Three fits one line at the width a
// group bubble has, even in the flat layout.
const NAMES = 3

export function ChangesCard({ changes, actions }) {
  if (changes === null || typeof changes !== 'object') return null
  const files = Array.isArray(changes.files) ? changes.files : []
  if (files.length === 0) return null
  const total = Number.isInteger(changes.total) ? changes.total : files.length
  const added = Number.isInteger(changes.added) ? changes.added : 0
  const deleted = Number.isInteger(changes.deleted) ? changes.deleted : 0
  const shown = files.slice(0, NAMES)
  const rest = total - shown.length
  const label = t(total === 1 ? '{count} file changed' : '{count} files changed', { count: total })
  return h(DeepView, {
    settled: true,
    className: 'bt-changes-card',
    ariaLabel: label,
    title: h('button', {
      type: 'button',
      className: 'bt-changes',
      'data-bt-changes': '',
      title: t('Review these changes'),
      onClick: () => actions.openChanges?.(changes),
    },
    h('span', { className: 'bt-changes-head' },
      h('span', { className: 'bt-changes-ico', 'aria-hidden': true }, h(DiffIcon)),
      h('span', { className: 'bt-changes-label' }, label),
      added > 0 ? h('span', { className: 'bt-changes-add' }, `+${added}`) : null,
      deleted > 0 ? h('span', { className: 'bt-changes-del' }, `−${deleted}`) : null)),
    summary: h('div', { className: 'bt-changes-files' },
      shown.map((file, index) => h('button', {
        key: `${file.index ?? index}:${file.path}`,
        type: 'button',
        className: 'bt-changes-file bt-changes-file-btn',
        'data-bt-changes-file': file.path,
        title: file.path,
        onClick: () => actions.openChanges?.({
          ...changes,
          initialFileIndex: Number.isInteger(file.index) ? file.index : index,
          initialPath: file.rawPath ?? file.path,
        }),
      }, file.path)),
      rest > 0 ? h('button', {
        type: 'button',
        className: 'bt-changes-file bt-changes-more bt-changes-file-btn',
        onClick: () => actions.openChanges?.(changes),
      }, t('and {count} more', { count: rest })) : null),
  })
}

export const CHANGES_CSS = `
.bt-q.bt-changes-card{--bt-q-py:8px;--bt-q-px:10px;gap:4px}
.bt-changes{display:flex;width:100%;min-width:0;padding:0;border:0;border-radius:6px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-changes:hover .bt-changes-label{color:var(--bt-accent)}
.bt-changes:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-changes-head{display:flex;align-items:center;gap:6px;min-width:0;width:100%}
.bt-changes-ico{display:inline-flex;color:var(--bt-ink-2)}
.bt-changes-label{font-weight:540;white-space:nowrap}
.bt-changes-add{color:var(--bt-green);font-variant-numeric:tabular-nums}
.bt-changes-del{color:var(--bt-danger);font-variant-numeric:tabular-nums}
.bt-changes-files{display:flex;flex-wrap:wrap;gap:2px 8px;min-width:0;color:var(--bt-ink-2);font-size:12px;line-height:17px}
.bt-changes-file{font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px}
.bt-changes-file-btn{padding:1px 4px;margin:-1px -4px;border:0;border-radius:6px;background:none;color:inherit;text-align:left;cursor:pointer}
.bt-changes-file-btn:hover{background:var(--bt-hover);color:var(--bt-accent)}
.bt-changes-file-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-changes-more{font-family:inherit}
`
