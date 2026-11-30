/**
 * The agent WebSocket, copied from Komari's `web/api/WebSocket.go` +
 * `web/agent/connections.go`.
 *
 * One socket per reporting agent. The agent dials out (it never listens), and
 * the socket is authenticated by the same per-host token as the HTTP plane, so a
 * socket is only ever a transport for a host the panel already knows — it grants
 * no capability the POST endpoint does not.
 *
 * The panel pushes work as JSON-RPC notifications down this socket and the agent
 * posts results back over HTTP; that split is upstream's, and it is deliberate:
 * command output is never lost to a socket that died between dispatch and reply.
 *
 * Liveness is a 30s ping. The agent also pings from its side, so a half-open TCP
 * connection is noticed by whichever end still runs.
 */

import { WebSocketServer } from 'ws'
import * as events from './events.js'
import { RPC_VERSION, errorResponse, isRequest, RPC_ERROR } from './rpc.js'

/** How often the panel pings an agent. */
const HEARTBEAT_MS = 30_000

/** Maximum frame the panel accepts from an agent (reports are a few KB). */
const MAX_PAYLOAD = 4 * 1024 * 1024

/**
 * Build the socket hub.
 * @param options.path - absolute pathname the upgrade route claims.
 * @param options.service - probe operations (`hostByToken`).
 * @param options.rpc - the JSON-RPC dispatcher.
 * @param options.log - `(level, message) => void`.
 */
export function createChannel(options) {
  const log = options.log ?? (() => {})
  const server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_PAYLOAD })
  /** hostId -> Set of open sockets. */
  const sockets = new Map()

  const heartbeat = setInterval(() => {
    for (const set of sockets.values()) {
      for (const socket of set) {
        if (socket.isAlive !== true) {
          socket.terminate()
          continue
        }
        socket.isAlive = false
        try {
          socket.ping()
        } catch {
          socket.terminate()
        }
      }
    }
  }, HEARTBEAT_MS)
  if (heartbeat.unref !== undefined) heartbeat.unref()

  /** Read the agent token from a handshake. */
  function handshakeToken(req) {
    const header = req.headers['x-probe-token']
    if (typeof header === 'string' && header !== '') return header
    const authorization = req.headers.authorization
    if (typeof authorization === 'string') {
      const match = authorization.match(/^Bearer\s+(.+)$/i)
      if (match !== null) return match[1].trim()
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      return url.searchParams.get('token') ?? ''
    } catch {
      return ''
    }
  }

  /** Answer a handshake that will not become a socket, then drop it. */
  function refuse(socket, status, message) {
    const body = `${message}\n`
    try {
      socket.write(
        `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\n`
        + 'connection: close\r\n'
        + 'content-type: text/plain; charset=utf-8\r\n'
        + `content-length: ${Buffer.byteLength(body)}\r\n`
        + '\r\n'
        + body,
      )
    } catch {
      // The peer may already be gone; nothing to report.
    }
    socket.destroy()
  }

  /** Message handler shared by every socket of one host. */
  function onMessage(host, req, socket, raw) {
    let message
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    } catch {
      try {
        socket.send(JSON.stringify(errorResponse(null, RPC_ERROR.parse, 'invalid JSON')))
      } catch { /* the socket may already be closed */ }
      return
    }
    const sourceAddress = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()
      || req.socket?.remoteAddress
      || ''
    void options.rpc.dispatch(host, message, { sourceAddress, transport: 'ws' })
      .then(reply => {
        if (reply !== null && reply !== undefined && isRequest(message)) {
          try {
            socket.send(JSON.stringify(reply))
          } catch { /* a closed socket needs no reply */ }
        }
      })
      .catch(error => {
        log('warn', `${host.name}: rpc failed: ${error instanceof Error ? error.message : String(error)}`)
        if (isRequest(message)) {
          try {
            socket.send(JSON.stringify(errorResponse(message.id, RPC_ERROR.internal, String(error))))
          } catch { /* ignore */ }
        }
      })
  }

  /**
   * Register one open socket for a host.
   * @param host - authenticated host.
   * @param req - the upgrade request.
   * @param socket - the established WebSocket.
   */
  function attach(host, req, socket) {
    let set = sockets.get(host.id)
    if (set === undefined) {
      set = new Set()
      sockets.set(host.id, set)
    }
    set.add(socket)
    socket.isAlive = true
    socket.on('pong', () => { socket.isAlive = true })
    socket.on('message', raw => onMessage(host, req, socket, raw))
    socket.on('error', error => {
      log('warn', `${host.name}: websocket error: ${error instanceof Error ? error.message : String(error)}`)
    })
    socket.on('close', () => {
      set.delete(socket)
      if (set.size === 0 && sockets.get(host.id) === set) {
        sockets.delete(host.id)
        events.setSink(host.id, undefined)
        log('info', `${host.name}: agent websocket closed`)
      }
    })

    // The push path: one notification per queued command, no queue involved.
    // Every open socket of the host receives it; the first success is enough,
    // and a host with no socket falls back to the queue in events.enqueue().
    events.setSink(host.id, event => {
      let sent = false
      for (const candidate of set) {
        if (candidate.readyState !== 1) continue
        try {
          candidate.send(JSON.stringify({ jsonrpc: RPC_VERSION, method: event.method, params: event.params }))
          sent = true
        } catch {
          // Try the next socket; this one is failing.
        }
      }
      return sent
    })
    log('info', `${host.name}: agent websocket connected from ${req.socket?.remoteAddress ?? 'unknown'}`)
  }

  return {
    /** Path this hub claims. */
    path: options.path,

    /**
     * HTTP upgrade handler registered on the web server.
     * @param req - the upgrade request.
     * @param socket - the raw socket.
     * @param head - bytes already read past the headers.
     */
    upgrade(req, socket, head) {
      let path = ''
      try {
        path = new URL(req.url ?? '/', 'http://localhost').pathname
      } catch {
        refuse(socket, 400, 'bad request target')
        return
      }
      log('info', `agent upgrade request: ${path}`)
      if (path !== options.path) {
        refuse(socket, 404, 'not found')
        return
      }
      // A browser always sends Origin on a WebSocket handshake; an agent never
      // does. Rejecting it keeps this plane unreachable from a page context,
      // which is the one place a leaked token could otherwise be replayed by a
      // script the operator happens to load.
      if (typeof req.headers.origin === 'string' && req.headers.origin !== '') {
        refuse(socket, 403, 'agent endpoint is not for browsers')
        return
      }
      const token = handshakeToken(req)
      const host = options.service.hostByToken(token)
      if (host === undefined) {
        refuse(socket, 401, 'invalid agent token')
        return
      }
      if (!host.enabled) {
        refuse(socket, 403, 'host is disabled')
        return
      }
      server.handleUpgrade(req, socket, head, ws => {
        attach(host, req, ws)
        server.emit('connection', ws, req)
      })
    },

    /** Whether a host currently holds a socket. */
    connected(hostId) {
      const set = sockets.get(hostId)
      return set !== undefined && set.size > 0
    },

    /** Open socket count, for the panel's status line. */
    size() {
      let total = 0
      for (const set of sockets.values()) total += set.size
      return total
    },

    /** Close every socket and stop the heartbeat (plugin unload). */
    close() {
      clearInterval(heartbeat)
      for (const set of sockets.values()) {
        for (const socket of set) socket.terminate()
      }
      sockets.clear()
      server.close()
    },
  }
}
