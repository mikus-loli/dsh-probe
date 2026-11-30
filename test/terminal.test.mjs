/**
 * The terminal bridge: two sockets per session, and the properties that make it
 * safe — a session belongs to one host, output is buffered until the page
 * attaches, and a dropped agent socket keeps the shell alive for a reattach.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import * as terminal from '../host/terminal.js'

/** A stand-in for a `ws` socket: records what the panel sends. */
class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1
    this.sent = []
    this.closed = false
  }

  send(data, options = {}) {
    this.sent.push({ data, binary: options.binary === true })
  }

  close(code, reason) {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.emit('close', code, reason)
  }

  /** Deliver one frame into the panel. */
  deliver(data, binary = false) {
    this.emit('message', binary ? Buffer.from(data) : data, binary)
  }

  /** Frames of one direction, as utf8 text. */
  get text() {
    return this.sent.filter(frame => !frame.binary).map(frame => String(frame.data))
  }

  get binary() {
    return this.sent.filter(frame => frame.binary)
  }
}

/** One session with both sockets attached. */
function pair(hostId = 'host-1') {
  const session = terminal.create(hostId)
  const agent = new FakeSocket()
  const browser = new FakeSocket()
  assert.equal(terminal.attachAgent(session.id, hostId, agent).ok, true)
  assert.equal(terminal.attachBrowser(session.id, browser).ok, true)
  agent.sent = []
  browser.sent = []
  return { id: session.id, agent, browser }
}

test('a session is created before either socket exists', () => {
  const session = terminal.create('host-1')
  assert.equal(session.hostId, 'host-1')
  const described = terminal.describe(session.id)
  assert.equal(described.agentConnected, false)
  assert.equal(described.browserConnected, false)
  terminal.close(session.id)
})

test('an agent may not attach to another host’s session', () => {
  const session = terminal.create('host-1')
  const result = terminal.attachAgent(session.id, 'host-2', new FakeSocket())
  assert.equal(result.ok, false)
  assert.equal(result.status, 403)
  terminal.close(session.id)
})

test('an unknown session is refused', () => {
  assert.equal(terminal.attachAgent('nope', 'host-1', new FakeSocket()).status, 404)
  assert.equal(terminal.attachBrowser('nope', new FakeSocket()).status, 404)
})

test('shell output is buffered until the page attaches, then replayed', () => {
  const session = terminal.create('host-1')
  const agent = new FakeSocket()
  terminal.attachAgent(session.id, 'host-1', agent)
  agent.deliver('early bytes', true)

  const browser = new FakeSocket()
  terminal.attachBrowser(session.id, browser)
  assert.equal(browser.binary.length, 1)
  assert.equal(Buffer.from(browser.binary[0].data).toString(), 'early bytes')
  terminal.close(session.id)
})

test('keystrokes travel as binary frames to the agent', () => {
  const { id, agent, browser } = pair()
  browser.deliver('ls\n', true)
  assert.equal(agent.binary.length, 1)
  assert.equal(Buffer.from(agent.binary[0].data).toString(), 'ls\n')
  terminal.close(id)
})

test('resize travels as a text control message', () => {
  const { id, agent, browser } = pair()
  browser.deliver(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
  assert.deepEqual(JSON.parse(agent.text[0]), { type: 'resize', cols: 120, rows: 40 })
  terminal.close(id)
})

test('a dropped agent socket tells the page and keeps the shell attachable', () => {
  const { id, agent, browser } = pair()
  agent.close()
  const controls = browser.text.map(text => JSON.parse(text))
  assert.equal(controls.at(-1).type, 'terminate')
  assert.equal(terminal.ready(id), false)
  // The session survives: a reconnecting agent lands on the same id.
  const again = new FakeSocket()
  assert.equal(terminal.attachAgent(id, 'host-1', again).ok, true)
  assert.equal(terminal.ready(id), true)
  terminal.close(id)
})

test('the agent’s ready frame reaches the page', () => {
  const { id, agent, browser } = pair()
  agent.deliver(JSON.stringify({ type: 'ready' }))
  assert.deepEqual(JSON.parse(browser.text.at(-1)), { type: 'ready' })
  terminal.close(id)
})

test('closing a session ends both sockets', () => {
  const { id, agent, browser } = pair()
  terminal.close(id)
  assert.equal(agent.closed, true)
  assert.equal(browser.closed, true)
  assert.equal(terminal.get(id), undefined)
})

test('a terminate request from the page closes the session', () => {
  const { id, browser } = pair()
  browser.deliver(JSON.stringify({ type: 'terminate' }))
  assert.equal(terminal.get(id), undefined)
})
