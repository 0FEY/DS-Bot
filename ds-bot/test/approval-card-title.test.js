import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalTitle } from '../src/client/approval-card.js'

test('a tool approval card asks what the Bot wants to do, like the other request cards', () => {
  assert.equal(approvalTitle({ tool: 'bash' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalTitle({ tool: 'exec_command' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalTitle({ tool: 'pwsh' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalTitle({ tool: 'vault_shell' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalTitle({ tool: 'write' }, 'Chief'), 'Allow Chief to change this file?')
  assert.equal(approvalTitle({ tool: 'apply_patch' }, 'Chief'), 'Allow Chief to change this file?')
  assert.equal(approvalTitle({ tool: 'web_fetch' }, 'Chief'), 'Allow Chief to use web_fetch?')
  // Without a Bot (Agent mode) it still asks the question.
  assert.equal(approvalTitle({ tool: 'bash' }), 'Run this command?')
  assert.equal(approvalTitle({ tool: 'edit' }), 'Change this file?')
  assert.equal(approvalTitle({ tool: 'web_fetch' }), 'Use web_fetch?')
  assert.equal(approvalTitle({}), 'Waiting for approval')
})
