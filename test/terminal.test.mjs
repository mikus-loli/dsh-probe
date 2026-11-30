import assert from 'node:assert/strict'
import test from 'node:test'
import * as terminal from '../host/terminal.js'

test('output is readable from an offset', () => {
  const session = terminal.open('host-1')
  terminal.appendOutput(session, 'hello ')
  const first = terminal.read(session, 0)
  assert.equal(first.data, 'hello ')
  assert.equal(first.seq, 6)

  terminal.appendOutput(session, 'world')
  const next = terminal.read(session, first.seq)
  assert.equal(next.data, 'world', 'a reader must only get what it has not seen')
})

test('the buffer drops old bytes but keeps the offset honest', () => {
  const session = terminal.open('host-1')
  // Push past the cap; the tail must survive and seq must keep counting.
  const chunk = 'x'.repeat(64 * 1024)
  for (let index = 0; index < 6; index += 1) terminal.appendOutput(session, chunk)
  assert.ok(session.buffer.length <= 256 * 1024, 'buffer must stay bounded')
  const all = terminal.read(session, 0)
  // Reading from 0 after trimming must not throw or return stale offsets.
  assert.ok(all.seq >= 6 * chunk.length)
  assert.ok(all.data.length <= 256 * 1024)
})

test('input is queued until the agent drains it', () => {
  const session = terminal.open('host-1')
  terminal.pushInput(session, 'ls\n')
  terminal.pushInput(session, 'pwd\n')
  assert.equal(terminal.drainInput(session), 'ls\npwd\n')
  assert.equal(terminal.drainInput(session), '', 'draining twice must not repeat input')
})

test('closing a session wakes the pending poll', async () => {
  const session = terminal.open('host-1')
  const waiting = terminal.waitForInput(session, 5000)
  terminal.close(session)
  await waiting
  assert.equal(session.closed, true)
})

test('an unknown session is not returned', () => {
  assert.equal(terminal.get('nope'), undefined)
})
