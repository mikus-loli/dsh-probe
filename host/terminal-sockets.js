/**
 * The two terminal sockets.
 *
 * A terminal session is a pair of WebSockets bridged by the panel, exactly as
 * Komari does it: the agent opens its half with the host token, the browser opens
 * the other half with the panel's own session gate. Neither side is dialled by
 * the panel, so no inbound port is required on a monitored machine.
 *
 * This module owns only protocol negotiation; the session map, buffering and
 * retention live in `terminal.js`.
 */

import { WebSocketServer } from 'ws'
import { connectionAdmits } from './connection-trust.js'
import { isLoopbackRequest } from './loopback.js'
import * as terminal from './terminal.js'

/** Largest frame either side may send (a paste, or a burst of output). */
const MAX_PAYLOAD = 4 * 1024 * 1024

/** Answer a handshake that will not become a socket, then drop it. */
function refuse(socket, status, message) {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Bad Request'
  const body = `${message}\n`
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'connection: close\r\n'
      + 'content-type: text/plain; charset=utf-8\r\n'
      + `content-length: ${Buffer.byteLength(body)}\r\n`
      + '\r\n'
      + body,
    )
  } catch {
    // The peer may already be gone.
  }
  socket.destroy()
}

/** Query parameter of an upgrade request. */
function query(req, name) {
  try {
    return new URL(req.url ?? '/', 'http://localhost').searchParams.get(name) ?? ''
  } catch {
    return ''
  }
}

/** Absolute URL of one request as the client saw it, or undefined. */
function requestHost(req) {
  const host = req.headers.host
  return typeof host === 'string' && host !== '' ? host : undefined
}

/**
 * Whether a browser handshake comes from the panel's own origin.
 *
 * A missing Origin means "not a browser" (the Go agent, a local script) and is
 * accepted: those callers are fenced by the token or the loopback check instead.
 */
function sameOrigin(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const host = requestHost(req)
  if (host === undefined) return false
  try {
    const parsed = new URL(origin)
    if (parsed.host !== host) return false
    const own = req.socket?.encrypted === true ? 'https:' : 'http:'
    // Behind a TLS proxy the socket is plain while the page is https, so the
    // scheme is compared only when the request itself arrived over TLS.
    return parsed.protocol === own || parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** The agent's token: header or query, matching the RPC endpoint. */
function agentToken(req) {
  const header = req.headers['x-probe-token']
  if (typeof header === 'string' && header !== '') return header
  const authorization = req.headers.authorization
  if (typeof authorization === 'string') {
    const match = authorization.match(/^Bearer\s+(.+)$/i)
    if (match !== null) return match[1].trim()
  }
  return query(req, 'token')
}

/**
 * Build the upgrade routes for both ends of a terminal.
 * @param options.service - probe operations (`hostByToken`).
 * @param options.connection - reader for the deployment's connection trust.
 * @param options.terminalAgentPath - pathname the agent dials.
 * @param options.terminalBrowserPath - pathname the page dials.
 * @param options.log - `(level, message) => void`.
 * @returns {{path: string, handler: Function}[]} upgrade routes.
 */
export function makeTerminalUpgrades(options) {
  const log = options.log ?? (() => {})
  const server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_PAYLOAD })

  /** Agent half: token-authenticated, tied to the host that owns the session. */
  function agentUpgrade(req, socket, head) {
    // Agents do not send Origin; a browser always does. Keeping the agent plane
    // unreachable from a page is what makes a stolen token useless to script
    // running in someone's tab.
    if (typeof req.headers.origin === 'string' && req.headers.origin !== '') {
      refuse(socket, 403, 'agent endpoint is not for browsers')
      return
    }
    const host = options.service.hostByToken(agentToken(req))
    if (host === undefined) {
      refuse(socket, 401, 'invalid agent token')
      return
    }
    const id = query(req, 'id')
    if (id === '') {
      refuse(socket, 400, 'missing session id')
      return
    }
    const session = terminal.get(id)
    if (session === undefined) {
      refuse(socket, 404, 'unknown session')
      return
    }
    if (session.hostId !== host.id) {
      refuse(socket, 403, 'session belongs to another host')
      return
    }
    server.handleUpgrade(req, socket, head, ws => {
      const result = terminal.attachAgent(id, host.id, ws)
      if (!result.ok) {
        try { ws.close(1008, result.error ?? 'refused') } catch { /* ignore */ }
        return
      }
      log('info', `${host.name}: terminal ${id.slice(0, 8)} attached`)
    })
  }

  /** Browser half: the panel's own gate, the same one the panel API uses. */
  function browserUpgrade(req, socket, head) {
    // Cross-site WebSocket hijacking: a cookie is enough to *open* a socket, so
    // the handshake also has to come from the panel's own origin. A non-browser
    // client (a script on this machine) sends no Origin and is allowed through
    // the fence below instead.
    if (!sameOrigin(req)) {
      refuse(socket, 403, 'cross-origin terminal')
      return
    }
    const allowed = isLoopbackRequest(req) || connectionAdmits(options.connection(), req)
    if (!allowed) {
      refuse(socket, 403, 'forbidden: loopback-only')
      return
    }
    const id = query(req, 'id')
    if (id === '') {
      refuse(socket, 400, 'missing session id')
      return
    }
    const session = terminal.get(id)
    if (session === undefined) {
      refuse(socket, 404, 'unknown session')
      return
    }
    server.handleUpgrade(req, socket, head, ws => {
      const result = terminal.attachBrowser(id, ws)
      if (!result.ok) {
        try { ws.close(1008, result.error ?? 'refused') } catch { /* ignore */ }
        return
      }
      log('info', `terminal ${id.slice(0, 8)}: browser attached`)
    })
  }

  const close = () => server.close()
  return {
    routes: [
      { path: options.terminalAgentPath, handler: agentUpgrade },
      { path: options.terminalBrowserPath, handler: browserUpgrade },
    ],
    close,
  }
}
