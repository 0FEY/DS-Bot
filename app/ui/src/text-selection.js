const SOURCE = '[data-text-interaction-source]'
const EDITOR = 'input, textarea, [contenteditable="true"]'

function elementOf(node) {
  if (node?.nodeType === 1) return node
  return node?.parentElement ?? (node?.parentNode?.nodeType === 1 ? node.parentNode : null)
}

function adjacentBranch(node, root, sibling) {
  for (let current = node; current !== root; current = current.parentNode) {
    if (current[sibling]) return current[sibling]
  }
  return null
}

function selectedEdge(node, offset, root, end) {
  if (node.nodeType === 3 && (end ? offset > 0 : offset < node.data.length)) return node

  // An element offset is between children. A text boundary can likewise use the
  // next block's first position without including any of that block's text.
  const sibling = end ? 'previousSibling' : 'nextSibling'
  const child = end ? 'lastChild' : 'firstChild'
  let current = node.childNodes[end ? offset - 1 : offset] ?? adjacentBranch(node, root, sibling)
  while (current !== null) {
    if (current.nodeType === 3 && current.data.length > 0) return current
    current = current[child] ?? adjacentBranch(current, root, sibling)
  }
  return null
}

export function readContainerSelection(container, selection) {
  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const rawText = selection.toString()
  const text = rawText.trim()
  if (text === '') return null
  const range = selection.getRangeAt(0)
  const anchor = elementOf(range.startContainer)
  const focus = elementOf(range.endContainer)
  if (!anchor || !focus || !container.contains(anchor) || !container.contains(focus)) return null
  if (anchor.closest(EDITOR) || focus.closest(EDITOR)) return null
  const common = range.commonAncestorContainer
  if (common?.nodeType === 1 && Array.from(common.querySelectorAll(EDITOR)).some(editor => range.intersectsNode(editor))) return null
  const rect = range.getBoundingClientRect()
  if (!rect || (rect.width === 0 && rect.height === 0)) return null

  const start = elementOf(selectedEdge(range.startContainer, range.startOffset, container, false))?.closest(SOURCE)
  const end = elementOf(selectedEdge(range.endContainer, range.endOffset, container, true))?.closest(SOURCE)
  const quotable = selection.rangeCount === 1 && Boolean(start && start === end)
  return {
    text,
    rawText,
    quotable,
    rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
  }
}
