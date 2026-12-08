export const selectionStyles = [
  ['.unrendered', 'display', 'none'],
  ['.decoration', 'user-select', 'none'],
  ['.prefixed', '-webkit-user-select', 'none'],
  ['.visibility-hidden', 'visibility', 'hidden'],
  ['.visibility-collapsed', 'visibility', 'collapse'],
]

export const selectionEdges = [
  { name: 'ends before the timestamp contents', end: 'stamp', endOffset: 0 },
  { name: 'ends at the start of timestamp text', end: 'stampText', endOffset: 0 },
  { name: 'ends before the next non-source block', end: 'stamp', endOffset: 0, stampClass: 'metadata' },
  { name: 'ends at a parent boundary after the bubble', end: 'group', endOffset: 1 },
  { name: 'starts at the end of preceding metadata', start: 'beforeText', startOffset: 9, end: 'lineText', endOffset: 10 },
  { name: 'includes timestamp characters', end: 'stampText', endOffset: 2, copyOnly: true },
  { name: 'includes preceding metadata characters', start: 'beforeText', startOffset: 7, end: 'lineText', endOffset: 10, copyOnly: true },
  { name: 'R3 quotes text from two messages', between: 'empty', end: 'nextText', endOffset: 4 },
  { name: 'ends in an editor', between: 'editor', end: 'editorText', endOffset: 3, hidden: true },
  { name: 'contains only layout whitespace', between: 'whitespace', start: 'space', end: 'space', endOffset: 2, hidden: true },
  { name: 'R2 ends at an empty input boundary', between: 'input', end: 'editor', endOffset: 0 },
  { name: 'R2 ends at an empty textarea boundary', between: 'textarea', end: 'editor', endOffset: 0 },
  { name: 'R2 ends at the start of an editable element', between: 'editor', end: 'editor', endOffset: 0 },
  { name: 'R2 ends at the start of nested editable text', between: 'nestedEditor', end: 'editorText', endOffset: 0 },
  { name: 'R2 starts at the end of nested editable text', before: 'nestedEditor', start: 'editorText', startOffset: 13, end: 'lineText', endOffset: 10 },
  { name: 'R2 starts at an empty textarea boundary', before: 'textarea', start: 'editor', startOffset: 0, end: 'lineText', endOffset: 10 },
  { name: 'R2 includes an empty input before the next block', between: 'input', end: 'nextText', endOffset: 0, hidden: true },
  { name: 'R2 includes an empty textarea before the next block', between: 'textarea', end: 'next', endOffset: 0, hidden: true },
  { name: 'R2 includes a filled editor between message sources', between: 'editor', end: 'nextText', endOffset: 4, hidden: true },
  { name: 'R2 stays inside an editor', between: 'editor', start: 'editorText', end: 'editorText', endOffset: 4, hidden: true },
  { name: 'R2 ignores a DOM range collapsed inside an input', between: 'input', start: 'editor', end: 'editor', endOffset: 0, inputSelection: true, hidden: true },
  { name: 'R2 tolerates a lightweight range with a common ancestor', between: 'input', end: 'group', endOffset: 1, lightRange: true },
  { name: 'R2 skips a layout whitespace node before the next block', between: 'whitespace', end: 'nextText', endOffset: 0 },
  { name: 'R2 skips a whitespace prefix in the endpoint text', between: 'prefix', end: 'prefixText', endOffset: 2 },
  { name: 'R2 skips a whitespace suffix in the starting text', before: 'metadataWithSuffix', start: 'beforeText', startOffset: 8, end: 'lineText', endOffset: 10 },
  { name: 'R2 skips a hidden subtree', between: 'hidden', end: 'nextText', endOffset: 0 },
  { name: 'R2 skips a display-none subtree', between: 'unrendered', end: 'nextText', endOffset: 0 },
  { name: 'R2 skips the descendants of decoration styled user-select none', between: 'decoration', end: 'nextText', endOffset: 0 },
  { name: 'R2 skips a prefixed user-select none decoration', between: 'prefixed', end: 'nextText', endOffset: 0 },
  { name: 'R2 retains selectable text inside user-select none', between: 'selectableOverride', end: 'nextText', endOffset: 0, copyOnly: true },
  { name: 'R2 quotes from a paragraph through a code block in one bubble', withCode: true, end: 'stamp', endOffset: 0 },
  { name: 'R3 quotes across two bubbles in one stack before the timestamp', withSecondBubble: true, end: 'stamp', endOffset: 0 },
  { name: 'R3 skips inherited visibility hidden before the timestamp', beforeStamp: 'visibilityHidden', visibility: 'hidden', end: 'stamp', endOffset: 0 },
  { name: 'R3 skips inherited visibility collapse before the timestamp', beforeStamp: 'visibilityCollapsed', visibility: 'collapse', end: 'stamp', endOffset: 0 },
  { name: 'R3 retains an explicit visibility visible override', beforeStamp: 'visibilityOverride', visibility: 'visible', end: 'stamp', endOffset: 0, copyOnly: true },
]

export function mountSelectionRange(document, edge) {
  function element(tag, attributes, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
    for (const child of children) {
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
    }
    return node
  }

  const editable = { id: 'editor', contenteditable: 'true' }
  const variants = {
    editor: () => element('div', editable, 'Editable text'),
    input: () => element('input', { id: 'editor' }),
    textarea: () => element('textarea', { id: 'editor' }),
    nestedEditor: () => element('div', editable, element('span', { id: 'editor-inner' }, 'Editable text')),
    prefix: () => element('div', { id: 'prefix' }, '  Metadata'),
    metadataWithSuffix: () => element('div', { id: 'before' }, 'Metadata  '),
    hidden: () => element('div', { hidden: '' }, element('span', {}, 'Hidden')),
    unrendered: () => element('div', { class: 'unrendered' }, element('span', {}, 'Hidden')),
    decoration: () => element('div', { class: 'decoration' }, element('span', {}, 'Decoration')),
    prefixed: () => element('div', { class: 'prefixed' }, 'Decoration'),
    selectableOverride: () => {
      const selectable = element('span', {}, element('b', {}, 'Selected'))
      selectable.style.setProperty('user-select', 'text')
      return element('div', { class: 'decoration' }, selectable)
    },
    visibilityHidden: () => element('div', { class: 'visibility-hidden' }, element('span', { 'data-visibility-probe': '' }, 'Hidden')),
    visibilityCollapsed: () => element('div', { class: 'visibility-collapsed' }, element('span', { 'data-visibility-probe': '' }, 'Collapsed')),
    visibilityOverride: () => {
      const visible = element('span', {}, element('b', { 'data-visibility-probe': '' }, 'Visible'))
      visible.style.setProperty('visibility', 'visible')
      return element('div', { class: 'visibility-hidden' }, visible)
    },
    whitespace: () => document.createTextNode('  '),
  }
  const line = element('p', {}, 'Final line of the message.')
  const source = { class: 'bt-bubble', 'data-text-interaction-source': '' }
  const bubble = element('div', source, line)
  if (edge.withCode) bubble.appendChild(element('pre', {}, element('code', {}, 'const answer = 42')))
  const before = edge.before ? variants[edge.before]() : element('div', { id: 'before' }, 'Previous!')
  const message = content => element('div', { class: 'bt-msg' }, element('div', { class: 'bt-msg-line' }, content))
  const group = element('div', { class: 'bt-astack' }, message(bubble))
  if (edge.withSecondBubble) group.appendChild(message(element('div', source, 'Second bubble in the message.')))
  if (edge.beforeStamp) group.appendChild(variants[edge.beforeStamp]())
  if (edge.between && edge.between !== 'empty') group.appendChild(variants[edge.between]())
  if (!edge.between) group.appendChild(element('div', { id: 'stamp', class: edge.stampClass ?? 'bt-utime' }, '12:34'))
  const next = element('div', { 'data-text-interaction-source': '' }, 'Next message.')
  const container = element('div', {}, before, group, next)
  document.body.appendChild(container)

  const stamp = container.querySelector('#stamp')
  const editor = container.querySelector('#editor')
  const nodes = {
    beforeText: container.querySelector('#before')?.firstChild,
    group,
    lineText: line.firstChild,
    stamp,
    stampText: stamp?.firstChild,
    next,
    nextText: next.firstChild,
    editor,
    editorText: (container.querySelector('#editor-inner') ?? editor)?.firstChild,
    space: group.lastChild,
    prefixText: container.querySelector('#prefix')?.firstChild,
  }
  const start = nodes[edge.start ?? 'lineText']
  const end = nodes[edge.end]
  const range = document.createRange()
  range.setStart(start, edge.startOffset ?? 0)
  range.setEnd(end, edge.endOffset)
  range.getBoundingClientRect = () => ({ left: 120, right: 260, top: 180, bottom: 202, width: 140, height: 22 })
  return { container, range, start, end }
}

export function selectionForEdge(edge, range, selection) {
  if (!edge.lightRange && !edge.inputSelection && selection) return selection
  const lightweight = {
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
    commonAncestorContainer: range.commonAncestorContainer,
    getBoundingClientRect: range.getBoundingClientRect,
  }
  return {
    isCollapsed: edge.inputSelection ? false : range.collapsed,
    rangeCount: 1,
    toString: () => edge.inputSelection ? 'Native input text' : range.toString(),
    getRangeAt: () => edge.lightRange ? lightweight : range,
  }
}
