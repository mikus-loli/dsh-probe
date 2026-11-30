/**
 * The agent plane's JSON-RPC envelope: the POST fallback (what the WebSocket
 * sends is the same message, so the transport is not what is under test here).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { call, makeRouteTable, makeService, tempHome } from './helpers.mjs'
import * as events from '../host/events.js'
import { RPC_PATH } from '../host/rpc.js'

function rpcRoute(table) {
  const found = table.find(item => item.path === RPC_PATH)
  assert.ok(found, 'rpc route missing')
  return found
}

const REPORT = { cpu: 11, mem: { total: 100, used: 40 }, disk: { total: 100, used: 30 }, load: [1, 2, 3], cores: 2 }

/** One POST to the RPC endpoint. */
function rpcPost(handler, token, body) {
  return call(handler, { method: 'POST', url: RPC_PATH, headers: { 'x-probe-token': token }, body })
}

test('a report notification is accepted with no reply body', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  const out = await rpcPost(handler, host.token, { jsonrpc: '2.0', method: 'agent.report', params: { report: REPORT } })
  // JSON-RPC says a notification gets no response at all.
  assert.equal(out.status, 204)
  assert.equal(out.text, '')
  assert.equal(service.views()[0].current.cpu, 11)
})

test('a report request answers with the work queued for the host', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  const command = service.submitCommand(host.id, 'echo hi')
  const out = await rpcPost(handler, host.token, {
    jsonrpc: '2.0',
    id: 7,
    method: 'agent.report',
    params: { report: REPORT },
  })
  assert.equal(out.status, 200)
  assert.equal(out.json.id, 7)
  const delivered = out.json.result.events
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].method, 'agent.exec')
  assert.equal(delivered[0].params.eventId, command.id)
})

test('an acknowledged event leaves the queue', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  service.submitCommand(host.id, 'echo hi')
  let out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 1, method: 'agent.report', params: { report: REPORT } })
  const [event] = out.json.result.events
  events.ack(host.id, [event.id])
  assert.equal(events.depth(host.id), 0)
  // A report that already carries the ack must clear it on ingest too.
  out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 2, method: 'agent.report', params: { report: REPORT } })
  assert.equal(events.depth(host.id), 0)
})

test('agent.pull hands over work without waiting for a report', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  service.submitFileOp(host.id, 'list', { path: '/' })
  const out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 'pull-1', method: 'agent.pull', params: {} })
  assert.equal(out.status, 200)
  assert.equal(out.json.result.events[0].method, 'agent.file')
})

test('results settle the request that produced them', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  const command = service.submitCommand(host.id, 'echo hi')
  let out = await rpcPost(handler, host.token, {
    jsonrpc: '2.0',
    method: 'agent.taskResult',
    params: { eventId: command.id, ok: true, code: 0, stdout: 'hi\n', stderr: '' },
  })
  assert.equal(out.status, 204)
  assert.equal(service.commandHistory(host.id)[0].state, 'done')
  assert.equal(service.commandHistory(host.id)[0].stdout, 'hi\n')

  const file = service.submitFileOp(host.id, 'stat', { path: '/' })
  out = await rpcPost(handler, host.token, {
    jsonrpc: '2.0',
    method: 'agent.file.result',
    params: { requestId: file.id, ok: true, result: { path: '/' } },
  })
  assert.equal(out.status, 204)
  assert.equal(service.fileOpStatus(host.id, file.id).state, 'done')
})

test('a live socket is pushed the event instead of the queue', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  const pushed = []
  events.setSink(host.id, message => {
    pushed.push(message)
    return true
  })
  try {
    const command = service.submitCommand(host.id, 'echo hi')
    assert.equal(pushed.length, 1)
    assert.equal(pushed[0].method, 'agent.exec')
    assert.equal(pushed[0].params.eventId, command.id)
    // Nothing was queued, so the POST reply has nothing to hand back.
    const out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 1, method: 'agent.report', params: { report: REPORT } })
    assert.deepEqual(out.json.result.events, [])
  } finally {
    events.setSink(host.id, undefined)
  }
})

test('a failed push falls back to the queue', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  events.setSink(host.id, () => false)
  try {
    service.submitCommand(host.id, 'echo hi')
    const out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 1, method: 'agent.report', params: { report: REPORT } })
    assert.equal(out.json.result.events.length, 1)
  } finally {
    events.setSink(host.id, undefined)
  }
})

test('bad tokens, bad versions and unknown methods are refused in JSON-RPC', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler

  let out = await rpcPost(handler, 'nope', { jsonrpc: '2.0', id: 1, method: 'agent.report', params: { report: REPORT } })
  assert.equal(out.status, 401)
  assert.equal(out.json.error.message, 'invalid agent token')

  out = await rpcPost(handler, 'ignored', 'not json')
  assert.equal(out.status, 401)

  const host = service.createHost({ name: 'web-2' })
  out = await rpcPost(handler, host.token, { jsonrpc: '1.0', id: 1, method: 'agent.report', params: { report: REPORT } })
  assert.equal(out.status, 200)
  assert.equal(out.json.error.code, -32600)

  out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 1, method: 'agent.nope', params: {} })
  assert.equal(out.json.error.code, -32601)

  out = await rpcPost(handler, host.token, { jsonrpc: '2.0', id: 1, method: 'agent.report', params: {} })
  assert.equal(out.json.error.code, -32602)
})

test('a batch is answered with one reply per request', async () => {
  tempHome()
  const { service } = makeService()
  const handler = rpcRoute(makeRouteTable(service)).handler
  const host = service.createHost({ name: 'web-1' })

  const out = await rpcPost(handler, host.token, [
    { jsonrpc: '2.0', id: 'a', method: 'agent.report', params: { report: REPORT } },
    { jsonrpc: '2.0', method: 'agent.report', params: { report: REPORT } },
  ])
  assert.equal(out.status, 200)
  assert.equal(Array.isArray(out.json), true)
  assert.equal(out.json.length, 1)
  assert.equal(out.json[0].id, 'a')
})
