/**
 * The WebSocket carrier end to end: a real HTTP server, the real hub, and the
 * `ws` client an agent would use.
 *
 * The point of these tests is the property the whole design rests on: a command
 * delivered down a live socket is *not* also queued, and a socket that breaks
 * puts the command back where the POST fallback can find it.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createChannel } from '../host/channel.js'
import * as events from '../host/events.js'
import { createRpc, RPC_PATH } from '../host/rpc.js'
import { makeService, tempHome, waitFor } from './helpers.mjs'

const REPORT = { cpu: 11, mem: { total: 100, used: 40 }, disk: { total: 100, used: 30 }, load: [1, 2, 3], cores: 2 }

/** Start the panel side of a socket: one channel, one RPC dispatcher. */
async function startPanel(service) {
  const rpc = createRpc({ service })
  const channel = createChannel({ path: RPC_PATH, service, rpc })
  const server = createServer((request, response) => { response.writeHead(404).end() })
  server.on('upgrade', (request, socket, head) => channel.upgrade(request, socket, head))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    channel,
    url: `ws://127.0.0.1:${port}${RPC_PATH}`,
    close: () => new Promise(resolve => {
      channel.close()
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

/** Open one socket and collect what the panel sends. */
async function connect(url, token) {
  const socket = new WebSocket(`${url}?token=${token}`)
  const received = []
  socket.on('message', raw => received.push(JSON.parse(raw.toString('utf8'))))
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return { socket, received }
}

test('a socket is refused without the host token', async () => {
  tempHome()
  const { service } = makeService()
  service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const socket = new WebSocket(`${panel.url}?token=wrong`)
    const status = await new Promise(resolve => {
      socket.once('unexpected-response', (request, response) => resolve(response.statusCode))
      socket.once('open', () => resolve(101))
      socket.once('error', () => {})
    })
    assert.equal(status, 401)
  } finally {
    await panel.close()
  }
})

test('a report arrives over the socket and marks the host online', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const { socket } = await connect(panel.url, host.token)
    await waitFor(() => panel.channel.connected(host.id))
    socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'agent.report', params: { report: REPORT } }))
    await waitFor(() => service.views()[0]?.current?.cpu === 11)
    assert.equal(service.views()[0].status, 'online')
    socket.close()
  } finally {
    await panel.close()
  }
})

test('a command reaches an open socket and is not queued', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const { socket, received } = await connect(panel.url, host.token)
    await waitFor(() => panel.channel.connected(host.id))
    const command = service.submitCommand(host.id, 'echo hi')
    await waitFor(() => received.length === 1)
    assert.equal(received[0].method, 'agent.exec')
    assert.equal(received[0].params.eventId, command.id)
    assert.equal(received[0].jsonrpc, '2.0')
    assert.equal(events.depth(host.id), 0)
    socket.close()
  } finally {
    await panel.close()
  }
})

test('a command queued while the socket is down is handed to the next report', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const first = await connect(panel.url, host.token)
    await waitFor(() => panel.channel.connected(host.id))
    first.socket.close()
    await waitFor(() => !panel.channel.connected(host.id))

    service.submitCommand(host.id, 'echo hi')
    assert.equal(events.depth(host.id), 1)

    // The POST fallback: the reply to the report carries the queued command.
    const reply = await new Promise((resolve, reject) => {
      const request = { jsonrpc: '2.0', id: 1, method: 'agent.report', params: { report: REPORT } }
      const rpc = createRpc({ service })
      void rpc.dispatch(host, request, { sourceAddress: '', transport: 'post' }).then(resolve, reject)
    })
    assert.equal(reply.result.events.length, 1)
    assert.equal(reply.result.events[0].method, 'agent.exec')
  } finally {
    await panel.close()
  }
})
