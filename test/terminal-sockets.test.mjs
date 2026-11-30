/**
 * The terminal upgrade routes: who may open each half of the bridge.
 *
 * The agent half is authenticated by the host token, the browser half by the
 * panel's own loopback/connection-trust fence. Both are checked at handshake, so
 * a session id alone is never a credential.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { WebSocket } from 'ws'
import * as terminal from '../host/terminal.js'
import { makeTerminalUpgrades } from '../host/terminal-sockets.js'
import { makeService, tempHome } from './helpers.mjs'

const AGENT_PATH = '/auth/dsh-probe/terminal'
const BROWSER_PATH = '/api/dsh-probe/terminal'

/** Start a server whose only routes are the two terminal upgrades. */
async function startPanel(service) {
  const upgrades = makeTerminalUpgrades({
    service,
    connection: () => undefined,
    terminalAgentPath: AGENT_PATH,
    terminalBrowserPath: BROWSER_PATH,
  })
  const routes = new Map(upgrades.routes.map(route => [route.path, route.handler]))
  const server = createServer((request, response) => { response.writeHead(404).end() })
  server.on('upgrade', (request, socket, head) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname
    const handler = routes.get(path)
    if (handler === undefined) {
      socket.destroy()
      return
    }
    handler(request, socket, head)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise(resolve => {
      upgrades.close()
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

/** Status of one handshake: 101 on success, the HTTP status otherwise. */
function handshake(url, headers = {}) {
  return new Promise(resolve => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => { socket.close(); resolve(101) })
    socket.once('unexpected-response', (request, response) => resolve(response.statusCode))
    socket.once('error', () => {})
  })
}

test('the agent half needs the host token and the right host', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const other = service.createHost({ name: 'web-2' })
  const panel = await startPanel(service)
  try {
    const session = terminal.create(host.id)
    assert.equal(
      await handshake(`${panel.url}${AGENT_PATH}?id=${session.id}&token=wrong`),
      401,
      'a bad token is refused',
    )
    assert.equal(
      await handshake(`${panel.url}${AGENT_PATH}?id=${session.id}&token=${other.token}`),
      403,
      'another host’s token is refused',
    )
    assert.equal(
      await handshake(`${panel.url}${AGENT_PATH}?id=nope&token=${host.token}`),
      404,
      'an unknown session is refused',
    )
    assert.equal(
      await handshake(`${panel.url}${AGENT_PATH}?id=${session.id}&token=${host.token}`),
      101,
      'the owning host attaches',
    )
    terminal.close(session.id)
  } finally {
    await panel.close()
  }
})

test('the agent half refuses a browser handshake', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const session = terminal.create(host.id)
    assert.equal(
      await handshake(`${panel.url}${AGENT_PATH}?id=${session.id}`, {
        authorization: `Bearer ${host.token}`,
        origin: 'https://evil.example',
      }),
      403,
      'a page must not reach the agent plane even with a valid token',
    )
    assert.equal(
      await handshake(`${panel.url}${AGENT_PATH}?id=${session.id}`, { authorization: `Bearer ${host.token}` }),
      101,
      'a non-browser client with the token is allowed',
    )
    terminal.close(session.id)
  } finally {
    await panel.close()
  }
})

test('the browser half refuses a cross-origin handshake', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const session = terminal.create(host.id)
    assert.equal(
      await handshake(`${panel.url}${BROWSER_PATH}?id=${session.id}`, { origin: 'https://evil.example' }),
      403,
      'cross-site WebSocket hijacking is refused',
    )
    assert.equal(
      await handshake(`${panel.url}${BROWSER_PATH}?id=${session.id}`),
      101,
      'a same-origin (or non-browser) client is allowed',
    )
    terminal.close(session.id)
  } finally {
    await panel.close()
  }
})

test('the browser half is fenced to loopback or trusted connections', async () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })
  const panel = await startPanel(service)
  try {
    const session = terminal.create(host.id)
    // The fake request in the unit-level helper reports a loopback peer, which
    // is the normal case for the panel page.
    assert.equal(await handshake(`${panel.url}${BROWSER_PATH}?id=${session.id}`), 101)
    terminal.close(session.id)
  } finally {
    await panel.close()
  }
})
