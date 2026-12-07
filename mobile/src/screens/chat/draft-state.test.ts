import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clearDrafts, keepDrafts } from './draft-state.ts'

const store = () => new Map<string, unknown>([
  ['secret:1/value', 'a'],
  ['secret:12/value', 'b'],
  ['question:s:1/custom', 'c'],
])

test('answering a card drops only its own drafts', () => {
  const drafts = store()
  clearDrafts(drafts, 'secret:1')
  assert.deepEqual([...drafts.keys()], ['secret:12/value', 'question:s:1/custom'])
  clearDrafts(drafts, undefined)
  assert.equal(drafts.size, 2)
})

test('a request that stops waiting takes its typed key with it', () => {
  const drafts = store()
  keepDrafts(drafts, 'secret:', ['secret:12'])
  assert.deepEqual([...drafts.keys()], ['secret:12/value', 'question:s:1/custom'])
  keepDrafts(drafts, 'secret:', [''])
  assert.deepEqual([...drafts.keys()], ['question:s:1/custom'])
})

test('past cards are told apart by their row, and no store outlives its chat', () => {
  const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  assert.match(read('./items.tsx'), /draftId=\{rowKey\}/)
  assert.match(read('../Chat.tsx'), /<Item rowKey=\{row\.key\}/)
  assert.match(read('../Chat.tsx'), /useMemo<Drafts>\(\(\) => new Map\(\), \[chatKey\]\)/)
  assert.doesNotMatch(read('./draft-state.ts'), /^const \w+ = new Map/m)
})
