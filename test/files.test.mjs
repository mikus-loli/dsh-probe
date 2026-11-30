import assert from 'node:assert/strict'
import test from 'node:test'
import * as files from '../host/files.js'

test('a file request stays pending until the agent answers', () => {
  const request = files.submit('host-1', 'list', { path: '/tmp' })
  const pending = files.find('host-1', request.id)
  assert.equal(pending?.state, 'pending')

  files.settle('host-1', { requestId: request.id, ok: true, result: { path: '/tmp', entries: [] } })
  const done = files.find('host-1', request.id)
  assert.equal(done?.state, 'done')
  assert.deepEqual(done?.result?.entries, [])
})

test('a failure carries its message and is not retried as success', () => {
  const request = files.submit('host-1', 'read', { path: '/nope' })
  files.settle('host-1', { requestId: request.id, ok: false, error: 'no such file' })
  const entry = files.find('host-1', request.id)
  assert.equal(entry?.state, 'failed')
  assert.equal(entry?.error, 'no such file')
})

test('an unknown request id is ignored', () => {
  // A retried result after a lost response must not reopen anything.
  files.settle('host-1', { requestId: 'not-a-request', ok: true })
  assert.equal(files.history('host-1').some(entry => entry.id === 'not-a-request'), false)
})
